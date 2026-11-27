import OpenAI from 'openai';
import type { Response } from 'express';
import {
  formatSSE,
  type DoneStatus,
  type EventData,
  type SSEEventType,
  type SSEPayload,
  type UIRuntimeContext
} from './protocol.js';
import { loadCheckpoint, saveCheckpoint, withThreadLock, type ThreadState } from './store.js';
import { buildLayeredMessages, compactHistoryIfNeeded } from './context.js';
import { AGENT_TOOLS, HIGH_RISK_TOOLS, executeTool } from './tools.js';
import { parseToolArguments, toToolCallView, type ChatMessage, type ToolCall } from './messages.js';

const DEFAULT_MODEL = process.env.MODEL_NAME || 'gpt-4o-mini';
const DEFAULT_MAX_STEPS = 5;
const MAX_STEPS = (() => {
  const raw = Number(process.env.MAX_AGENT_STEPS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_STEPS;
})();
const MODEL_TIMEOUT_MS = (() => {
  const raw = Number(process.env.MODEL_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
})();
const HEARTBEAT_MS = 15_000;

let sharedClient: OpenAI | null = null;

/** 惰性单例：允许在进程启动后再设置环境变量（也便于测试注入） */
export function getModelClient(): OpenAI {
  if (!sharedClient) {
    sharedClient = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      baseURL: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      timeout: MODEL_TIMEOUT_MS,
      maxRetries: 1
    });
  }
  return sharedClient;
}

export interface RunAgentOptions {
  userMessage?: string;
  resumeApproved?: boolean;
  uiContext?: UIRuntimeContext;
  signal?: AbortSignal;
  client?: OpenAI;
  model?: string;
}

interface ToolOutcome {
  id: string;
  name: string;
  result: string;
}

/** 一批调用按顺序串行执行：工具可能带副作用，并行执行会引入竞态 */
async function executeBatch(calls: ToolCall[]): Promise<ToolOutcome[]> {
  const outcomes: ToolOutcome[] = [];
  for (const call of calls) {
    const parsed = parseToolArguments(call.function.arguments);
    const result = parsed.ok
      ? await executeTool(call.function.name, parsed.args)
      : `工具参数解析失败（${parsed.error}）：本轮未执行该工具。请重新生成合法 JSON 参数，或向用户确认所需参数，严禁猜测。`;
    outcomes.push({ id: call.id, name: call.function.name, result });
  }
  return outcomes;
}

/** 每个 tool_call_id 都必须落一条 tool 消息，这是序列合法的前提 */
function pushToolResults(state: ThreadState, outcomes: ToolOutcome[]): void {
  for (const outcome of outcomes) {
    state.messages.push({ role: 'tool', tool_call_id: outcome.id, content: outcome.result } as ChatMessage);
  }
}

function isAbortError(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  const code = (err as { code?: string })?.code;
  return name === 'AbortError' || name === 'APIUserAbortError' || code === 'ABORT_ERR';
}

function translateUpstreamError(err: unknown): string {
  const e = err as { status?: number; message?: string; name?: string };
  const message = e?.message ?? '';
  if (e?.name === 'APIConnectionTimeoutError' || /timeout|timed out/i.test(message)) {
    return '模型服务响应超时，已中止本轮推理。可稍后重试，或缩小本次排查范围。';
  }
  if (e?.status === 401) return '模型服务鉴权失败（401）：请检查 OPENAI_API_KEY 配置。';
  if (e?.status === 429) return '模型服务触发限流（429）：请降低并发或稍后重试。';
  if (typeof e?.status === 'number' && e.status >= 500) return `模型服务暂时不可用（${e.status}），请稍后重试。`;
  if (e?.status === 400) return `请求被模型服务拒绝（400）：${message || '参数不合法'}。若与历史消息有关，请新建会话重试。`;
  return `引擎运行异常：${message || '未知错误'}`;
}

export async function runAgentLoop(res: Response, threadId: string, options: RunAgentOptions): Promise<void> {
  const signal = options.signal;
  const model = options.model ?? DEFAULT_MODEL;
  const client = options.client ?? getModelClient();

  let finished = false;
  const canWrite = (): boolean => !signal?.aborted && !res.writableEnded && !res.destroyed;

  const emit = <T extends SSEEventType>(type: T, data: EventData<T>): void => {
    if (!canWrite()) return;
    res.write(formatSSE({ threadId, type, data, timestamp: Date.now() } as SSEPayload));
  };

  // done 是所有终止路径的统一收尾，且只发一次；前端据此关闭 loading 态
  const done = (status: DoneStatus): void => {
    if (finished) return;
    finished = true;
    emit('done', { status });
  };

  const heartbeat = setInterval(() => {
    if (canWrite()) res.write(': ping\n\n');
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    await withThreadLock(threadId, async () => {
      const state = loadCheckpoint(threadId);

      if (options.resumeApproved !== undefined) {
        const pending = state.pendingToolCalls ?? [];
        if (pending.length === 0) {
          emit('error', { code: 'no_pending_approval', message: '当前会话没有待审批的高危操作，请勿重复提交审批结果。' });
          done('no_pending_approval');
          return;
        }

        state.pendingToolCalls = null;

        if (options.resumeApproved) {
          emit('tool_call', { status: 'approved_executing', calls: pending.map(toToolCallView) });
          const outcomes = await executeBatch(pending);
          pushToolResults(state, outcomes);
          emit('tool_result', { results: outcomes });
        } else {
          const rejectMsg = '人工审批已拒绝该高危操作。请告知用户操作已取消，并提供手动排查步骤，不要再次发起同一操作。';
          const outcomes = pending.map((call) => ({ id: call.id, name: call.function.name, result: rejectMsg }));
          pushToolResults(state, outcomes);
          emit('tool_result', { results: outcomes });
        }
        saveCheckpoint(state);
      } else if (typeof options.userMessage === 'string' && options.userMessage.trim() !== '') {
        if ((state.pendingToolCalls ?? []).length > 0) {
          emit('error', {
            code: 'invalid_request',
            message: '当前会话存在待审批的高危操作，请先批准或拒绝后再继续对话，避免状态机错位。'
          });
          done('failed');
          return;
        }
        state.messages.push({ role: 'user', content: options.userMessage } as ChatMessage);
        saveCheckpoint(state);
      } else {
        emit('error', { code: 'invalid_request', message: '请求缺少有效 message，已忽略本次请求。' });
        done('failed');
        return;
      }

      const compacted = await compactHistoryIfNeeded(client, model, state, undefined, undefined, signal);
      if (compacted) {
        emit('thought', { message: '历史上下文较长，已自动完成滑动窗口摘要压缩' });
        saveCheckpoint(state);
      }

      for (let step = 1; step <= MAX_STEPS; step++) {
        if (signal?.aborted) {
          done('aborted');
          return;
        }

        emit('thought', { step, message: '正在结合业务现场与历史状态进行推理...' });

        const messages = buildLayeredMessages(state, options.uiContext);
        const completion = await client.chat.completions.create(
          { model, messages, tools: AGENT_TOOLS, tool_choice: 'auto' },
          signal ? { signal } : undefined
        );

        const assistant = completion.choices[0]?.message;
        if (!assistant) {
          emit('error', { code: 'upstream_error', message: '模型未返回有效响应，请稍后重试。' });
          done('failed');
          return;
        }

        const calls = (Array.isArray(assistant.tool_calls) ? assistant.tool_calls : []) as ToolCall[];

        if (calls.length > 0) {
          state.messages.push(assistant as ChatMessage);

          const risky = calls.filter((call) => HIGH_RISK_TOOLS.has(call.function.name));
          if (risky.length > 0) {
            // 整批挂起：一次审批覆盖整批，天然保证每个 tool_call_id 最终都有回复
            state.pendingToolCalls = calls;
            saveCheckpoint(state);
            emit('approval_required', {
              calls: calls.map(toToolCallView),
              warning: `检测到 ${risky.length} 项生产环境高危写操作，状态机已整批挂起等待人工确认`
            });
            done('interrupted_for_approval');
            return;
          }

          saveCheckpoint(state);
          emit('tool_call', { status: 'executing', calls: calls.map(toToolCallView) });
          const outcomes = await executeBatch(calls);
          pushToolResults(state, outcomes);
          saveCheckpoint(state);
          emit('tool_result', { results: outcomes });
          continue;
        }

        const text = typeof assistant.content === 'string' ? assistant.content : '';
        state.messages.push({ role: 'assistant', content: text } as ChatMessage);
        saveCheckpoint(state);
        if (text.trim() !== '') emit('text', { content: text });
        done('completed');
        return;
      }

      emit('error', {
        code: 'fuse_tripped',
        message: `触发防死循环熔断（超过 ${MAX_STEPS} 步上限）。请缩小排查范围、补充更具体的服务名或报错信息后重试。`
      });
      done('fuse_tripped');
    });
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      done('aborted');
    } else {
      emit('error', { code: 'upstream_error', message: translateUpstreamError(err) });
      done('failed');
    }
  } finally {
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  }
}