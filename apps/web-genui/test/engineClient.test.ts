/**
 * engineClient 单测：注入 fake fetch，验证流式读取、分片拼接与错误转译。
 * 不发起真实网络请求，因此受限环境同样可跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EngineRequestError, streamChat, streamResume } from '../lib/engineClient.js';
import type { EventData, SSEEventType } from '../lib/protocol.js';

function frame<T extends SSEEventType>(type: T, data: EventData<T>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ threadId: 't1', type, data, timestamp: 1 })}\n\n`;
}

function streamResponse(chunks: string[], status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } });
}

function fakeFetch(handler: (url: string, init: RequestInit | undefined) => Response): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => handler(String(url), init)) as unknown as typeof fetch;
}

test('正常流：跨分片的事件全部按序回调', async () => {
  const raw = frame('thought', { step: 1, message: '推理' }) + frame('text', { content: '结论' });
  const cut = raw.indexOf('data: ') + 10;
  const received: string[] = [];

  await streamChat(
    { baseUrl: 'http://engine.test', fetchImpl: fakeFetch(() => streamResponse([raw.slice(0, cut), raw.slice(cut)])) },
    { threadId: 't1', message: '排查 order-service', onEvent: (event) => received.push(event.type) }
  );

  assert.deepEqual(received, ['thought', 'text']);
});

test('chat 与 resume 分别打到正确端点，且 resume 传布尔值', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = fakeFetch((url, init) => {
    calls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
    return streamResponse([frame('done', { status: 'completed' })]);
  });

  await streamChat({ baseUrl: 'http://engine.test', fetchImpl }, { threadId: 't1', message: 'hi', onEvent: () => {} });
  await streamResume({ baseUrl: 'http://engine.test', fetchImpl }, { threadId: 't1', approved: false, onEvent: () => {} });

  assert.equal(calls[0].url, 'http://engine.test/api/chat');
  assert.equal(calls[0].body.message, 'hi');
  assert.equal(calls[1].url, 'http://engine.test/api/resume');
  assert.equal(calls[1].body.approved, false);
});

test('非 2xx 且带 error 字段时，抛出引擎给出的可读文案', async () => {
  const fetchImpl = fakeFetch(
    () =>
      new Response(JSON.stringify({ error: 'message 必须是非空字符串。' }), {
        status: 400,
        headers: { 'content-type': 'application/json' }
      })
  );

  await assert.rejects(
    () => streamChat({ baseUrl: 'http://engine.test', fetchImpl }, { threadId: 't1', message: 'hi', onEvent: () => {} }),
    (error: unknown) => {
      assert.ok(error instanceof EngineRequestError);
      assert.equal(error.status, 400);
      assert.equal(error.message, 'message 必须是非空字符串。');
      return true;
    }
  );
});

test('非 2xx 且响应体不是 JSON 时，退回状态码级文案', async () => {
  const fetchImpl = fakeFetch(() => new Response('<html>502</html>', { status: 502 }));

  await assert.rejects(
    () => streamChat({ baseUrl: 'http://engine.test', fetchImpl }, { threadId: 't1', message: 'hi', onEvent: () => {} }),
    /HTTP 502/
  );
});

test('响应没有 body 时给出明确错误，而不是静默成功', async () => {
  const fetchImpl = fakeFetch(() => new Response(null, { status: 204 }));

  await assert.rejects(
    () => streamChat({ baseUrl: 'http://engine.test', fetchImpl }, { threadId: 't1', message: 'hi', onEvent: () => {} }),
    /未返回可读的流式响应/
  );
});