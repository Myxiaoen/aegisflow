/**
 * 与 `packages/agent-engine/src/protocol.ts` 对齐的事件契约。
 *
 * 同步要求（见 AGENTS.md 4.3 节）：引擎侧改动事件或载荷形状时，必须同时改本文件；
 * 反之亦然。前端不得自行发明字段，也不允许用 any 承载载荷。
 */

export interface ToolCallView {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ThoughtPayload {
  step?: number;
  message: string;
}

export interface ToolCallPayload {
  status: 'executing' | 'approved_executing';
  calls: ToolCallView[];
}

export interface ToolResultPayload {
  results: Array<{ id: string; name: string; result: string }>;
}

export interface ApprovalRequiredPayload {
  calls: ToolCallView[];
  warning: string;
}

export interface TextPayload {
  content: string;
}

export type ErrorCode =
  | 'invalid_request'
  | 'no_pending_approval'
  | 'upstream_error'
  | 'fuse_tripped'
  | 'aborted';

export interface ErrorPayload {
  code: ErrorCode;
  message: string;
}

export type DoneStatus =
  | 'completed'
  | 'interrupted_for_approval'
  | 'no_pending_approval'
  | 'fuse_tripped'
  | 'aborted'
  | 'failed';

export interface DonePayload {
  status: DoneStatus;
}

/** 审批恢复时前端回传的结论，对应 `/api/resume` 的 `approved` 布尔值 */
export type ApprovalDecisionInput = 'approved' | 'rejected';

export interface EventDataMap {
  thought: ThoughtPayload;
  tool_call: ToolCallPayload;
  tool_result: ToolResultPayload;
  approval_required: ApprovalRequiredPayload;
  text: TextPayload;
  error: ErrorPayload;
  done: DonePayload;
}

export type SSEEventType = keyof EventDataMap;

export interface EventEnvelope<T extends SSEEventType, D> {
  threadId: string;
  type: T;
  data: D;
  timestamp: number;
}

export type SSEPayload = { [K in SSEEventType]: EventEnvelope<K, EventDataMap[K]> }[SSEEventType];

export type EventData<T extends SSEEventType> = EventDataMap[T];

export interface UIRuntimeContext {
  userId?: string;
  userRole?: string;
  activePage?: string;
  selectedResourceId?: string;
}

export const EVENT_TYPES: readonly SSEEventType[] = [
  'thought',
  'tool_call',
  'tool_result',
  'approval_required',
  'text',
  'error',
  'done'
] as const;

export function isSSEEventType(value: unknown): value is SSEEventType {
  return typeof value === 'string' && (EVENT_TYPES as readonly string[]).includes(value);
}

export function isSSEPayload(value: unknown): value is SSEPayload {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.threadId === 'string' &&
    isSSEEventType(candidate.type) &&
    typeof candidate.timestamp === 'number' &&
    typeof candidate.data === 'object' &&
    candidate.data !== null
  );
}