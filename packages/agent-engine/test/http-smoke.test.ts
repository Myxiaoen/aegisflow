/**
 * HTTP 层冒烟：验证 express 路由、400 前置校验与真实 SSE 传输。
 * 部分受限运行环境禁止同进程 loopback，此时本用例显式跳过而不是伪装通过。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import OpenAI from 'openai';
import { createApp } from '../src/app.js';
import { startMockUpstream } from './support/mockUpstream.js';
import { postJson } from './support/httpClient.js';
import { parseSSE, typesOf } from './support/sse.js';

process.env.AEGIS_CHECKPOINT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-http-'));

async function loopbackWorks(): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = http.createServer((_req, res) => res.end('ok'));
    probe.on('error', () => resolve(false));
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      const request = http.request({ hostname: '127.0.0.1', port, path: '/', method: 'GET' }, (response) => {
        response.resume();
        response.on('end', () => {
          probe.closeAllConnections?.();
          probe.close();
          resolve(true);
        });
      });
      request.on('error', () => {
        probe.closeAllConnections?.();
        probe.close();
        resolve(false);
      });
      request.setTimeout(2000, () => {
        request.destroy();
        resolve(false);
      });
      request.end();
    });
  });
}

test('HTTP 层：400 前置校验与 SSE 传输', async (t) => {
  if (!(await loopbackWorks())) {
    t.skip('当前运行环境禁止同进程 loopback，已跳过 HTTP 层冒烟');
    return;
  }

  const upstream = await startMockUpstream([{ kind: 'text', content: '根因：堆内存不足。' }]);
  const client = new OpenAI({ apiKey: 'test-key', baseURL: upstream.baseURL, maxRetries: 0 });
  const app = createApp({ client, model: 'mock-model' });

  const server = await new Promise<Server>((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  try {
    const badThread = await postJson(`${base}/api/chat`, { threadId: '../escape', message: 'hi' });
    assert.equal(badThread.status, 400);

    const emptyMessage = await postJson(`${base}/api/chat`, { threadId: 'smoke-1', message: '  ' });
    assert.equal(emptyMessage.status, 400);

    const badApproved = await postJson(`${base}/api/resume`, { threadId: 'smoke-1', approved: 'false' });
    assert.equal(badApproved.status, 400);

    const ok = await postJson(`${base}/api/chat`, { threadId: 'smoke-1', message: '排查 order-service' });
    assert.equal(ok.status, 200);
    assert.match(String(ok.headers['content-type']), /text\/event-stream/);
    assert.deepEqual(typesOf(parseSSE(ok.body)), ['thought', 'text', 'done']);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await upstream.close();
  }
});