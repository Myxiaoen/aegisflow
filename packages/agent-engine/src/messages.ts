/**
 * 消息序列不变量。
 *
 * 模型服务（OpenAI 兼容接口）强制要求：assistant 消息里的每一个 tool_calls.id，
 * 都必须在紧随其后的 tool 消息里得到回应，中间不能插入其他角色的消息。
 * 一旦违反，后续每次请求都会 400，且非法序列会随 checkpoint 落盘，使会话永久不可用。
 *
 * 因此本文件是引擎唯一的序列收敛点：读盘时归一、压缩时按边界切割、发送前自检。
 */
import type OpenAI from 'openai';
import type { ToolCallView } from './protocol.js';

export type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
export type ToolCall = OpenAI.Chat.Completions.ChatCompletionMessageToolCall;

type AssistantMessage = Extract<ChatMessage, { role: 'assistant' }>;
type ToolMessage = Extract<ChatMessage, { role: 'tool' }>;

export function toolCallsOf(message: ChatMessage): ToolCall[] {
  if (message.role !== 'assistant') return [];
  const calls = (message as { tool_calls?: ToolCall[] }).tool_calls;
  return Array.isArray(calls) ? calls : [];
}

export function toolCallIdOf(message: ChatMessage): string | null {
  if (message.role !== 'tool') return null;
  const id = (message as { tool_call_id?: string }).tool_call_id;
  return typeof id === 'string' ? id : null;
}

export type ParsedArguments =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

/** 模型给出的 arguments 是字符串，可能不是合法 JSON。解析失败必须显式暴露，不能当空对象执行。 */
export function parseToolArguments(raw: string | undefined): ParsedArguments {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: true, args: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, args: parsed as Record<string, unknown> };
    }
    return { ok: false, error: '工具参数必须是 JSON 对象' };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export function toToolCallView(call: ToolCall): ToolCallView {
  const parsed = parseToolArguments(call.function.arguments);
  return { id: call.id, name: call.function.name, args: parsed.ok ? parsed.args : {} };
}

/**
 * 把历史消息收敛为「要么配对完整，要么尾部整批待审批」两种合法形态。
 *
 * - 无主的 tool 消息（其 assistant 已被压缩或不存在）→ 丢弃
 * - 中途被其他角色消息打断的批次 → 剥掉未被回应的 id，只保留已回应的部分
 * - 被完全打断且没有文本的 assistant → 连同其回复一起丢弃
 * - 位于数组末尾、且一条回复都没有的批次 → 视为合法的「待审批挂起」原样保留
 */
export function normalizeToolSequence(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let group: { assistant: AssistantMessage; calls: ToolCall[]; replies: Map<string, ToolMessage> } | null = null;

  const close = (isTail: boolean): void => {
    if (!group) return;
    const { assistant, calls, replies } = group;
    const answered = calls.filter((call) => replies.has(call.id));

    if (answered.length === calls.length) {
      out.push(assistant);
      for (const call of answered) out.push(replies.get(call.id)!);
    } else if (isTail && answered.length === 0) {
      out.push(assistant);
    } else if (answered.length === 0) {
      const content = (assistant as { content?: unknown }).content;
      if (typeof content === 'string' && content.trim() !== '') {
        out.push({ role: 'assistant', content } as AssistantMessage);
      }
    } else {
      out.push({ ...assistant, tool_calls: answered } as AssistantMessage);
      for (const call of answered) out.push(replies.get(call.id)!);
    }
    group = null;
  };

  for (const message of messages) {
    const calls = toolCallsOf(message);
    if (calls.length > 0) {
      close(false);
      group = { assistant: message as AssistantMessage, calls, replies: new Map() };
      continue;
    }
    if (message.role === 'tool') {
      const id = toolCallIdOf(message);
      if (group && id && group.calls.some((call) => call.id === id) && !group.replies.has(id)) {
        group.replies.set(id, message as ToolMessage);
      }
      continue;
    }
    close(false);
    out.push(message);
  }
  close(true);
  return out;
}

/** 校验一段「准备发给模型」的消息序列是否合法；返回 null 表示合法。 */
export function findSequenceProblem(messages: ChatMessage[]): string | null {
  const pending = new Set<string>();
  for (const message of messages) {
    const calls = toolCallsOf(message);
    if (calls.length > 0) {
      if (pending.size > 0) return `仍有未回应的 tool_call_id 就开始了新一批调用：${[...pending].join(', ')}`;
      for (const call of calls) pending.add(call.id);
      continue;
    }
    if (message.role === 'tool') {
      const id = toolCallIdOf(message);
      if (!id || !pending.has(id)) return `tool 消息没有对应的 assistant 调用：${id ?? '<空>'}`;
      pending.delete(id);
      continue;
    }
    if (pending.size > 0) return `assistant(tool_calls) 之后被非 tool 消息打断，未回应：${[...pending].join(', ')}`;
  }
  if (pending.size > 0) return `仍缺少 tool 回复：${[...pending].join(', ')}`;
  return null;
}

/** 尾部仍是「整批待审批」的调用；用于读盘后重建审批状态。 */
export function derivePendingToolCalls(messages: ChatMessage[]): ToolCall[] | null {
  const last = messages[messages.length - 1];
  if (!last) return null;
  const calls = toolCallsOf(last);
  return calls.length > 0 ? calls : null;
}

/**
 * 丢弃尾部未被回应的调用。
 * 用于「落盘了 assistant 调用但没落盘审批状态」的崩溃窗口：让模型重新决策，而不是凭空发起高危操作。
 */
export function dropTrailingUnansweredCalls(messages: ChatMessage[]): ChatMessage[] {
  const last = messages[messages.length - 1];
  if (!last) return messages;
  const calls = toolCallsOf(last);
  if (calls.length === 0) return messages;

  const head = messages.slice(0, -1);
  const content = (last as { content?: unknown }).content;
  if (typeof content === 'string' && content.trim() !== '') {
    head.push({ role: 'assistant', content } as AssistantMessage);
  }
  return head;
}