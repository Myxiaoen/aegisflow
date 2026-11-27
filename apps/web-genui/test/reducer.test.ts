/**
 * 状态归约单测：验证「整批载荷 + 审批挂起 + done 收尾」这条主链路的界面状态流转。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  abortRequest,
  beginRequest,
  failRequest,
  initialState,
  markDecision,
  reduceEvent,
  type StreamState
} from '../lib/reducer.js';
import type { EventData, SSEEventType, SSEPayload } from '../lib/protocol.js';

function evt<T extends SSEEventType>(type: T, data: EventData<T>): SSEPayload {
  return { threadId: 't1', type, data, timestamp: 1 } as SSEPayload;
}

const twoCalls = [
  { id: 'call_A', name: 'read_server_log', args: { service_name: 'order-service' } },
  { id: 'call_B', name: 'read_server_log', args: { service_name: 'pay-service' } }
];

function feed(state: StreamState, payloads: SSEPayload[]): StreamState {
  return payloads.reduce((current, payload) => reduceEvent(current, payload), state);
}

test('并行两个调用：一张卡片承载整批，状态进入流式', () => {
  const state = feed(beginRequest(initialState), [evt('tool_call', { status: 'executing', calls: twoCalls })]);

  assert.equal(state.phase, 'streaming');
  assert.equal(state.items.length, 1);
  const item = state.items[0];
  assert.equal(item.kind, 'tool_call');
  if (item.kind !== 'tool_call') throw new Error('unreachable');
  assert.equal(item.calls.length, 2);
});

test('审批挂起后 done(interrupted_for_approval) 仍停留在审批态', () => {
  let state = feed(beginRequest(initialState), [
    evt('approval_required', { calls: twoCalls, warning: '含高危写操作' })
  ]);

  assert.equal(state.phase, 'awaiting_approval');
  assert.equal(state.items.length, 1);

  state = reduceEvent(state, evt('done', { status: 'interrupted_for_approval' }));

  assert.equal(state.phase, 'awaiting_approval', '不能退回 idle，否则输入框会误解锁');
  assert.equal(state.lastDone, 'interrupted_for_approval');
});

test('点批准后进入新一轮流式，并收到整批结果', () => {
  let state = feed(beginRequest(initialState), [
    evt('approval_required', { calls: twoCalls, warning: '含高危写操作' }),
    evt('done', { status: 'interrupted_for_approval' })
  ]);

  const approval = state.items[0];
  if (approval.kind !== 'approval') throw new Error('unreachable');

  state = markDecision(state, approval.id, 'approved');
  const decided = state.items[0];
  assert.equal(decided.kind, 'approval');
  if (decided.kind !== 'approval') throw new Error('unreachable');
  assert.equal(decided.decision, 'approved');

  state = feed(beginRequest(state), [
    evt('tool_call', { status: 'approved_executing', calls: twoCalls }),
    evt('tool_result', {
      results: [
        { id: 'call_A', name: 'read_server_log', result: 'log-A' },
        { id: 'call_B', name: 'read_server_log', result: 'log-B' }
      ]
    }),
    evt('text', { content: '已重启并观察' }),
    evt('done', { status: 'completed' })
  ]);

  assert.equal(state.phase, 'idle');
  assert.equal(state.lastDone, 'completed');
  const results = state.items.filter((item) => item.kind === 'tool_result');
  assert.equal(results.length, 1);
});

test('拒绝审批同样能收尾，不会产生执行结果', () => {
  let state = feed(beginRequest(initialState), [evt('approval_required', { calls: twoCalls, warning: 'w' })]);
  const approval = state.items[0];
  if (approval.kind !== 'approval') throw new Error('unreachable');

  state = markDecision(state, approval.id, 'rejected');
  state = feed(beginRequest(state), [
    evt('tool_result', { results: [{ id: 'call_A', name: 'restart_service', result: '人工审批已拒绝' }] }),
    evt('text', { content: '已取消，建议手动排查' }),
    evt('done', { status: 'completed' })
  ]);

  assert.equal(state.phase, 'idle');
  assert.equal(state.items.filter((item) => item.kind === 'tool_result').length, 1);
  assert.equal(state.items.filter((item) => item.kind === 'text').length, 1);
});

test('error + done 收尾，loading 必须解除', () => {
  const state = feed(beginRequest(initialState), [
    evt('thought', { step: 1, message: '推理中' }),
    evt('error', { code: 'fuse_tripped', message: '触发熔断' }),
    evt('done', { status: 'fuse_tripped' })
  ]);

  assert.equal(state.phase, 'idle');
  assert.equal(state.lastDone, 'fuse_tripped');
  assert.equal(state.items.filter((item) => item.kind === 'error').length, 1);
});

test('done 之后的迟到帧被忽略', () => {
  let state = feed(beginRequest(initialState), [evt('text', { content: '第一段' }), evt('done', { status: 'completed' })]);
  const before = state.items.length;

  state = reduceEvent(state, evt('text', { content: '迟到的一段' }));

  assert.equal(state.items.length, before);
});

test('网络异常与主动中止都能回到 idle', () => {
  const failed = failRequest(beginRequest(initialState), '连接被重置');
  assert.equal(failed.phase, 'idle');
  assert.equal(failed.lastDone, 'failed');
  assert.equal(failed.items.filter((item) => item.kind === 'error').length, 1);

  const aborted = abortRequest(beginRequest(initialState));
  assert.equal(aborted.phase, 'idle');
  assert.equal(aborted.lastDone, 'aborted');
});