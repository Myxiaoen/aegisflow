/**
 * 会话断点持久化。
 *
 * 关键约束：
 * 1. 写入必须原子（tmp + rename），否则进程在写一半时被杀会留下半截 JSON；
 * 2. 读到损坏文件必须隔离并自愈，绝不因为一条坏断点让 threadId 永久不可用；
 * 3. 读盘时统一收敛消息序列，并据此重建「待审批批次」，避免历史脏数据继续下发。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  derivePendingToolCalls,
  dropTrailingUnansweredCalls,
  normalizeToolSequence,
  type ChatMessage,
  type ToolCall
} from './messages.js';

export interface ThreadState {
  threadId: string;
  summary: string;
  messages: ChatMessage[];
  /** 等待人工审批的整批调用；null 表示没有挂起操作 */
  pendingToolCalls: ToolCall[] | null;
  updatedAt: number;
}

const THREAD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** checkpoint 目录允许用环境变量覆盖，避免从不同工作目录启动时状态分裂 */
export function checkpointDir(): string {
  const dir = process.env.AEGIS_CHECKPOINT_DIR || path.resolve(process.cwd(), '.checkpoints');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 路径穿越防护：threadId 来自外部请求，必须命中白名单才能拼进文件路径。 */
export function validateThreadId(threadId: string): void {
  if (typeof threadId !== 'string' || !THREAD_ID_PATTERN.test(threadId)) {
    throw new Error('threadId 非法：仅允许字母、数字、下划线、连字符（1-64 位），已拒绝访问会话状态。');
  }
}

function checkpointPath(threadId: string): string {
  validateThreadId(threadId);
  return path.join(checkpointDir(), `${threadId}.json`);
}

function emptyState(threadId: string): ThreadState {
  return { threadId, summary: '', messages: [], pendingToolCalls: null, updatedAt: Date.now() };
}

function quarantine(filePath: string): void {
  const target = `${filePath}.corrupt-${Date.now()}`;
  try {
    fs.renameSync(filePath, target);
    console.warn(`[store] checkpoint 无法解析，已隔离到 ${target}，该会话按空状态继续。`);
  } catch {
    try {
      fs.rmSync(filePath, { force: true });
      console.warn(`[store] checkpoint 无法解析且隔离失败，已删除 ${filePath}。`);
    } catch {
      console.warn(`[store] checkpoint 无法解析且无法隔离：${filePath}`);
    }
  }
}

export function loadCheckpoint(threadId: string): ThreadState {
  const filePath = checkpointPath(threadId);
  if (!fs.existsSync(filePath)) return emptyState(threadId);

  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return emptyState(threadId);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    quarantine(filePath);
    return emptyState(threadId);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { messages?: unknown }).messages)) {
    quarantine(filePath);
    return emptyState(threadId);
  }
  return restoreState(threadId, parsed as Record<string, unknown>);
}

function restoreState(threadId: string, parsed: Record<string, unknown>): ThreadState {
  const normalized = normalizeToolSequence(parsed.messages as ChatMessage[]);

  // 兼容旧字段 pendingToolCall，并统一升级为整批语义
  const legacy = parsed.pendingToolCall as ToolCall | null | undefined;
  const declared: ToolCall[] = Array.isArray(parsed.pendingToolCalls)
    ? (parsed.pendingToolCalls as ToolCall[])
    : legacy
      ? [legacy]
      : [];

  const tail = derivePendingToolCalls(normalized);
  let messages = normalized;
  let pendingToolCalls: ToolCall[] | null;

  if (declared.length === 0) {
    // 崩溃窗口：assistant 调用已落盘但审批状态没落盘。丢弃尾部调用，让模型重新决策，
    // 避免对未经审批的操作直接执行或误发审批卡。
    messages = dropTrailingUnansweredCalls(messages);
    pendingToolCalls = null;
  } else if (tail) {
    const declaredIds = new Set(declared.map((call) => call.id));
    const kept = tail.filter((call) => declaredIds.has(call.id));
    pendingToolCalls = kept.length > 0 ? kept : null;
    if (kept.length === 0) messages = dropTrailingUnansweredCalls(messages);
  } else {
    pendingToolCalls = null;
  }

  return {
    threadId,
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    messages,
    pendingToolCalls,
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now()
  };
}

/** 原子写入：先写同目录临时文件再 rename，读端永远看到完整 JSON。 */
export function saveCheckpoint(state: ThreadState): void {
  const filePath = checkpointPath(state.threadId);
  state.updatedAt = Date.now();
  const payload = JSON.stringify(state, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`;

  fs.writeFileSync(tmpPath, payload, 'utf-8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 清理临时文件失败不影响主流程，下一次写入会覆盖
    }
    throw err;
  }
}

// 同一 threadId 的整个「读取状态 → 推理 → 写回状态」周期互斥，避免并发请求互相覆盖 checkpoint。
// 锁按 threadId 粒度隔离，不同会话之间互不阻塞；不引入外部依赖。
const threadLocks = new Map<string, Promise<void>>();

export async function withThreadLock<T>(threadId: string, task: () => Promise<T>): Promise<T> {
  validateThreadId(threadId);
  const previous = threadLocks.get(threadId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  threadLocks.set(threadId, current);

  await previous;
  try {
    return await task();
  } finally {
    release();
    if (threadLocks.get(threadId) === current) {
      threadLocks.delete(threadId);
    }
  }
}