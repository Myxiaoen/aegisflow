/**
 * SSE 解析器单测：覆盖分片边界、CRLF、心跳注释、残缺帧等现实情况。
 * 零依赖（只用 node:test），受限环境同样可跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSSEParser } from '../lib/sse.js';
import type { EventData, SSEEventType } from '../lib/protocol.js';

function frame<T extends SSEEventType>(type: T, data: EventData<T>, eol = '\n'): string {
  const envelope = JSON.stringify({ threadId: 't1', type, data, timestamp: 1 });
  return [`event: ${type}`, `data: ${envelope}`, '', ''].join(eol);
}

test('一个分片里有多条事件时全部返回', () => {
  const parser = createSSEParser();
  const events = parser.push(frame('thought', { step: 1, message: '推理中' }) + frame('text', { content: '结论' }));

  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.type), ['thought', 'text']);
  assert.deepEqual(events[0].data, { step: 1, message: '推理中' });
});

test('事件在 data 中间被切断时，等下一片补齐再返回', () => {
  const parser = createSSEParser();
  const raw = frame('text', { content: '切开的正文' });
  const cut = raw.indexOf('data: ') + 12;

  assert.equal(parser.push(raw.slice(0, cut)).length, 0);
  const events = parser.push(raw.slice(cut));

  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, { content: '切开的正文' });
});

test('CRLF 换行同样能解析', () => {
  const parser = createSSEParser();
  const events = parser.push(frame('text', { content: 'crlf' }, '\r\n'));

  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, { content: 'crlf' });
});

test('心跳注释行被忽略，不影响后续事件', () => {
  const parser = createSSEParser();
  const events = parser.push(': ping\n\n' + frame('text', { content: 'ok' }) + ': ping\n\n');

  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, { content: 'ok' });
});

test('缺少结尾空行时先缓存，补上空行后才返回', () => {
  const parser = createSSEParser();
  const raw = frame('text', { content: '等待收尾' });

  assert.equal(parser.push(raw.slice(0, -2)).length, 0);
  assert.equal(parser.push('\n\n').length, 1);
});

test('坏 JSON 与非事件帧被丢弃且不抛错', () => {
  const parser = createSSEParser();

  assert.deepEqual(parser.push('event: text\ndata: {oops\n\n'), []);
  assert.deepEqual(parser.push('data: {"threadId":"t1","type":"unknown","data":{},"timestamp":1}\n\n'), []);
  assert.deepEqual(parser.push('data: {"threadId":"t1"}\n\n'), []);
});

test('flush 会把缓冲区里最后一段完整事件吐出来', () => {
  const parser = createSSEParser();
  const raw = frame('text', { content: '末尾' });

  assert.equal(parser.push(raw.slice(0, -2)).length, 0);
  const events = parser.flush();

  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, { content: '末尾' });
});

test('flush 后缓冲区清空，不会重复吐出同一条事件', () => {
  const parser = createSSEParser();
  parser.push(frame('thought', { message: '一次性' }));

  assert.equal(parser.flush().length, 0);
  assert.equal(parser.flush().length, 0);
});