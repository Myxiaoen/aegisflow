/**
 * 事件 → 界面状态的纯函数归约（无框架依赖，可直接单测）。
 *
 * 关键规则：`done` 收尾后忽略迟到帧；`done(interrupted_for_approval)` 停留在审批态，
 * 否则输入框会被错误解锁。
 */
import type {
  ApprovalDecisionInput,
  DoneStatus,
  ErrorPayload,
  SSEPayload,
  ToolCallPayload,
  ToolCallView,
  ToolResultPayload
} from './protocol.js';

export type Phase = 'idle' | 'streaming' | 'awaiting_approval';
export type ApprovalDecision = 'pending' | 'approved' | 'rejected';

export interface ThoughtItem {
  kind: 'thought';
  id: string;
  step?: number;
  message: string;
}

export interface ToolCallItem {
  kind: 'tool_call';
  id: string;
  status: ToolCallPayload['status'];
  calls: ToolCallView[];
}

export interface ToolResultItem {
  kind: 'tool_result';
  id: string;
  results: ToolResultPayload['results'];
}

export interface TextItem {
  kind: 'text';
  id: string;
  content: string;
}

export interface ErrorItem {
  kind: 'error';
  id: string;
  code: ErrorPayload['code'];
  message: string;
}

export interface ApprovalItem {
  kind: 'approval';
  id: string;
  calls: ToolCallView[];
  warning: string;
  decision: ApprovalDecision;
}

export type StreamItem = ThoughtItem | ToolCallItem | ToolResultItem | TextItem | ErrorItem | ApprovalItem;

export interface StreamState {
  phase: Phase;
  items: StreamItem[];
  /** 单调递增，用于生成稳定 key */
  seq: number;
  /** 最近一次 done 的状态；非 null 表示本轮已收尾 */
  lastDone: DoneStatus | null;
}

export const initialState: StreamState = { phase: 'idle', items: [], seq: 0, lastDone: null };

function append(state: StreamState, item: StreamItem): StreamState {
  return { ...state, seq: state.seq + 1, items: [...state.items, item] };
}

/** 发起请求：进入流式态，允许接收新事件 */
export function beginRequest(state: StreamState): StreamState {
  return { ...state, phase: 'streaming', lastDone: null };
}

/** 归约一条 SSE 事件 */
export function reduceEvent(state: StreamState, event: SSEPayload): StreamState {
  if (state.lastDone !== null && event.type !== 'done') return state;

  const id = `i${state.seq + 1}`;

  switch (event.type) {
    case 'thought':
      return append(state, { kind: 'thought', id, step: event.data.step, message: event.data.message });

    case 'tool_call':
      return {
        ...append(state, { kind: 'tool_call', id, status: event.data.status, calls: event.data.calls }),
        phase: 'streaming'
      };

    case 'tool_result':
      return append(state, { kind: 'tool_result', id, results: event.data.results });

    case 'approval_required':
      return {
        ...append(state, {
          kind: 'approval',
          id,
          calls: event.data.calls,
          warning: event.data.warning,
          decision: 'pending'
        }),
        phase: 'awaiting_approval'
      };

    case 'text':
      return append(state, { kind: 'text', id, content: event.data.content });

    case 'error':
      return append(state, { kind: 'error', id, code: event.data.code, message: event.data.message });

    case 'done':
      return {
        ...state,
        phase: event.data.status === 'interrupted_for_approval' ? 'awaiting_approval' : 'idle',
        lastDone: event.data.status
      };

    default:
      return state;
  }
}

/** 标记审批结论；点过之后按钮应禁用，避免重复提交 */
export function markDecision(state: StreamState, approvalId: string, decision: ApprovalDecisionInput): StreamState {
  return {
    ...state,
    items: state.items.map((item) =>
      item.kind === 'approval' && item.id === approvalId ? { ...item, decision } : item
    )
  };
}

/** 请求因网络异常/中止而终止（引擎没有发 done 的情况） */
export function failRequest(state: StreamState, message: string): StreamState {
  const next = append(state, { kind: 'error', id: `i${state.seq + 1}`, code: 'upstream_error', message });
  return { ...next, phase: 'idle', lastDone: 'failed' };
}

/** 主动中止后的收尾 */
export function abortRequest(state: StreamState): StreamState {
  return { ...state, phase: 'idle', lastDone: 'aborted' };
}