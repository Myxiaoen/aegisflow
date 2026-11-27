/**
 * HTTP 冒烟用的 OpenAI 兼容 mock 端点（仅在允许 loopback 的环境实际执行）。
 * 序列校验复用 support/sequenceOracle.ts，避免两套口径漂移。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { sequenceViolation } from './sequenceOracle.js';

export interface ScriptedCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type ScriptedReply = { kind: 'tool_calls'; calls: ScriptedCall[] } | { kind: 'text'; content: string };

export interface RecordedRequest {
  status: number;
  messages: Array<Record<string, unknown>>;
}

export interface MockUpstream {
  baseURL: string;
  requests: RecordedRequest[];
  violations: string[];
  close(): Promise<void>;
}

export async function startMockUpstream(
  script: ScriptedReply[],
  options: { repeatLast?: boolean } = {}
): Promise<MockUpstream> {
  const queue = [...script];
  const requests: RecordedRequest[] = [];
  const violations: string[] = [];

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      if (!req.url || !req.url.endsWith('/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }

      let payload: Record<string, any>;
      try {
        payload = JSON.parse(raw || '{}');
      } catch {
        requests.push({ status: 400, messages: [] });
        violations.push('请求体不是合法 JSON');
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '请求体不是合法 JSON' } }));
        return;
      }

      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const violation = sequenceViolation(messages);
      if (violation) {
        violations.push(violation);
        requests.push({ status: 400, messages });
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: violation, type: 'invalid_request_error' } }));
        return;
      }

      let reply: ScriptedReply | undefined;
      if (queue.length > 1) reply = queue.shift();
      else if (options.repeatLast) reply = queue[queue.length - 1];
      else reply = queue.shift();
      const resolved: ScriptedReply = reply ?? { kind: 'text', content: '默认回复' };

      requests.push({ status: 200, messages });

      const message =
        resolved.kind === 'tool_calls'
          ? {
              role: 'assistant',
              content: null,
              tool_calls: resolved.calls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) }
              }))
            }
          : { role: 'assistant', content: resolved.content };

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `cmpl-mock-${requests.length}`,
          object: 'chat.completion',
          created: 0,
          model: 'mock-model',
          choices: [
            {
              index: 0,
              finish_reason: resolved.kind === 'tool_calls' ? 'tool_calls' : 'stop',
              message
            }
          ]
        })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    violations,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}