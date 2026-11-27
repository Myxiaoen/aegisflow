/**
 * 分层上下文拼装与滑动窗口压缩。
 *
 * 压缩的切割点绝不能落在 tool 消息上，否则会把 assistant(tool_calls) 压进摘要、
 * 却把它的 tool 回复留在窗口里，形成「孤儿 tool 消息」——下一次请求直接 400。
 */
import type OpenAI from 'openai';
import { normalizeToolSequence, type ChatMessage } from './messages.js';
import type { ThreadState } from './store.js';
import type { UIRuntimeContext } from './protocol.js';

const BASE_SYSTEM_PROMPT = `你是 AegisFlow 企业智能运维与业务排障助手。
核心行为红线：
1. 排查任何服务异常前，必须先调用 read_server_log 获取真实日志，严禁凭空猜测报错原因。
2. 涉及重启服务、修改配置等写操作，必须调用 restart_service，系统会自动触发人工审批护栏。
3. 回答保持精炼、结构化，直接给出根因与建议动作。`;

/** 拼装 4 层运行时上下文：静态人设 + UI 现场环境 + 历史压缩摘要 + 近期原始对话 */
export function buildLayeredMessages(
  state: ThreadState,
  uiContext?: UIRuntimeContext
): ChatMessage[] {
  const runtimeLines: string[] = [];
  if (uiContext?.userId) runtimeLines.push(`- 当前操作人: ${uiContext.userId} (${uiContext.userRole || '普通研发'})`);
  if (uiContext?.activePage) runtimeLines.push(`- 前端停留页面: ${uiContext.activePage}`);
  if (uiContext?.selectedResourceId) runtimeLines.push(`- 当前选中目标资源: ${uiContext.selectedResourceId}`);

  const runtimeBlock = runtimeLines.length > 0 ? `\n\n[运行时业务现场上下文]\n${runtimeLines.join('\n')}` : '';
  const summaryBlock = state.summary ? `\n\n[早期历史对话压缩摘要]\n${state.summary}` : '';

  const systemMessage: ChatMessage = {
    role: 'system',
    content: `${BASE_SYSTEM_PROMPT}${runtimeBlock}${summaryBlock}`
  };

  return [systemMessage, ...state.messages];
}

/**
 * 选择压缩切割点：从「至少保留 minRetain 条」的位置向前回退，直到不落在 tool 消息上。
 * 落点一定是 user / assistant 消息，因此 [0, cutoff) 与 [cutoff, end) 都保持配对完整。
 */
export function pickCompactionCutoff(messages: ChatMessage[], minRetain = 4): number {
  let cutoff = Math.max(0, messages.length - minRetain);
  while (cutoff > 0 && messages[cutoff]?.role === 'tool') cutoff--;
  return cutoff;
}

/** 滑动窗口压缩：把早期对话与冗长工具日志压进 state.summary，保留最近若干条原始消息 */
export async function compactHistoryIfNeeded(
  client: OpenAI,
  model: string,
  state: ThreadState,
  maxMessages = 10,
  minRetain = 4,
  signal?: AbortSignal
): Promise<boolean> {
  if (state.messages.length <= maxMessages) return false;

  const cutoff = pickCompactionCutoff(state.messages, minRetain);
  if (cutoff <= 0) return false;

  const toCompress = state.messages.slice(0, cutoff);
  const retained = state.messages.slice(cutoff);

  const serializedHistory = toCompress
    .map((m) => `[${m.role}]: ${typeof m.content === 'string' ? m.content : JSON.stringify(m)}`)
    .join('\n');

  const res = await client.chat.completions.create(
    {
      model,
      messages: [
        {
          role: 'system',
          content:
            '你是上下文压缩引擎。请将以下早期对话和工具日志提炼为 200 字以内的客观事实摘要，保留已确认的报错结论、服务名和操作结果，丢弃冗余日志堆栈。'
        },
        {
          role: 'user',
          content: `已有摘要：${state.summary || '无'}\n\n新增待压缩记录：\n${serializedHistory}`
        }
      ]
    },
    signal ? { signal } : undefined
  );

  const summary = res.choices[0]?.message?.content;
  if (typeof summary === 'string' && summary.trim() !== '') state.summary = summary;
  // 防御性收敛：即使历史脏数据进来，写回的状态也必须是合法序列
  state.messages = normalizeToolSequence(retained);
  return true;
}