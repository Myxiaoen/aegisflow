/**
 * SSE 协议唯一真相源。
 * 前端只允许按 type 消费 data，且每个 type 的载荷形状在此处强制约束（禁止再出现 data: any）。
 */

export interface ToolCallView {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** 推理步提示；step 缺省表示非推理步的系统性提示（如上下文压缩通知） */
export interface ThoughtPayload {
  step?: number;
  message: string;
}

/** 一批工具调用的执行中通知。approved_executing 表示由人工审批恢复后执行 */
export interface ToolCallPayload {
  status: 'executing' | 'approved_executing';
  calls: ToolCallView[];
}

export interface ToolResultPayload {
  results: Array<{ id: string; name: string; result: string }>;
}

/** 整批高危调用挂起等待人工确认；批准或拒绝会对整批生效 */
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

interface EventDataMap {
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

export function formatSSE(payload: SSEPayload): string {
  return `event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`;
}