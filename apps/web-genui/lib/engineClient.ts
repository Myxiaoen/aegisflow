/**
 * 引擎客户端：POST 发起请求，边收边解析 SSE。
 * fetch 可注入，便于在无网络环境做单测。
 */
import { createSSEParser } from './sse.js';
import type { SSEPayload, UIRuntimeContext } from './protocol.js';

export class EngineRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'EngineRequestError';
    this.status = status;
  }
}

export interface EngineClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

export interface StreamRequest {
  threadId: string;
  message?: string;
  approved?: boolean;
  uiContext?: UIRuntimeContext;
  signal?: AbortSignal;
  onEvent(event: SSEPayload): void;
}

export async function streamChat(options: EngineClientOptions, request: StreamRequest): Promise<void> {
  return postStream(
    `${options.baseUrl}/api/chat`,
    { threadId: request.threadId, message: request.message, uiContext: request.uiContext },
    options,
    request
  );
}

export async function streamResume(options: EngineClientOptions, request: StreamRequest): Promise<void> {
  return postStream(
    `${options.baseUrl}/api/resume`,
    { threadId: request.threadId, approved: request.approved },
    options,
    request
  );
}

async function postStream(
  url: string,
  payload: Record<string, unknown>,
  options: EngineClientOptions,
  request: StreamRequest
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: request.signal
  });

  if (!response.ok) {
    let detail = `引擎返回 HTTP ${response.status}`;
    try {
      const body: unknown = await response.json();
      if (typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string') {
        detail = (body as { error: string }).error;
      }
    } catch {
      // 非 JSON 错误体：保留状态码级信息
    }
    throw new EngineRequestError(response.status, detail);
  }

  if (!response.body) throw new EngineRequestError(response.status, '引擎未返回可读的流式响应');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = createSSEParser();

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      for (const event of parser.push(decoder.decode(value, { stream: true }))) request.onEvent(event);
    }
  }

  const tail = decoder.decode();
  if (tail) {
    for (const event of parser.push(tail)) request.onEvent(event);
  }
  for (const event of parser.flush()) request.onEvent(event);
}