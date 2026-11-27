/**
 * 引擎行为测试（进程内）：真实 runAgentLoop + 真实 store + 真实 SSE 格式化，
 * 只有模型端点与 HTTP 响应对象是替身，因此不依赖网络，可在受限环境稳定运行。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgentLoop, type RunAgentOptions } from '../src/loop.js';
import { loadCheckpoint } from '../src/store.js';
import { createFakeModelClient, type FakeModelClientOptions, type ScriptedReply } from './support/fakeModelClient.js';
import { createFakeResponse } from './support/fakeResponse.js';
import { parseSSE, typesOf, type ParsedEvent } from './support/sse.js';

process.env.AEGIS_CHECKPOINT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-engine-'));

const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, args });

interface SendBody {
  message?: string;
  resume?: boolean;
  signal?: AbortSignal;
}

interface Scenario {
  events: ParsedEvent[];
  types: string[];
  ended: boolean;
}

function setup(script: ScriptedReply[], options: FakeModelClientOptions = {}) {
  const fake = createFakeModelClient(script, options);

  return {
    requests: fake.requests,
    violations: fake.violations,
    async send(threadId: string, body: SendBody = {}): Promise<Scenario> {
      const harness = createFakeResponse();
      const runOptions: RunAgentOptions = { client: fake.client, model: 'fake-model', signal: body.signal };
      if (typeof body.resume === 'boolean') runOptions.resumeApproved = body.resume;
      if (typeof body.message === 'string') runOptions.userMessage = body.message;

      await runAgentLoop(harness.res, threadId, runOptions);

      const events = parseSSE(harness.raw());
      return { events, types: typesOf(events), ended: harness.isEnded() };
    },
    lastDone(events: ParsedEvent[]) {
      return events[events.length - 1];
    }
  };
}

test('并行两个只读调用：全部执行，序列合法（P0-1 回归）', async () => {
  const scenario = setup([
    {
      kind: 'tool_calls',
      calls: [
        call('call_A', 'read_server_log', { service_name: 'order-service' }),
        call('call_B', 'read_server_log', { service_name: 'pay-service' })
      ]
    },
    { kind: 'text', content: '两个服务都出现连接池耗尽。' }
  ]);

  const result = await scenario.send('t-parallel', { message: '同时排查 order-service 和 pay-service' });

  assert.deepEqual(result.types, ['thought', 'tool_call', 'tool_result', 'thought', 'text', 'done']);
  assert.equal(result.ended, true, '响应流必须被关闭');
  assert.equal(result.events[1].data.calls.length, 2);
  assert.deepEqual(
    result.events[2].data.results.map((item: any) => item.id),
    ['call_A', 'call_B']
  );
  assert.equal(result.events[5].data.status, 'completed');
  assert.deepEqual(scenario.violations, [], '不应出现非法消息序列');

  const answeredIds = scenario.requests[1].messages
    .filter((message: any) => message.role === 'tool')
    .map((message: any) => message.tool_call_id);
  assert.deepEqual(answeredIds.sort(), ['call_A', 'call_B']);
});

test('同一批里含高危操作：整批挂起，一次批准后整批执行', async () => {
  const scenario = setup([
    {
      kind: 'tool_calls',
      calls: [
        call('call_log', 'read_server_log', { service_name: 'order-service' }),
        call('call_restart', 'restart_service', { service_name: 'order-service', reason: 'OOM' })
      ]
    },
    { kind: 'text', content: '已重启并观察连接池水位。' }
  ]);

  const first = await scenario.send('t-approval', { message: '看看日志，必要时重启 order-service' });
  assert.deepEqual(first.types, ['thought', 'approval_required', 'done']);
  assert.equal(first.events[1].data.calls.length, 2);
  assert.equal(first.events[2].data.status, 'interrupted_for_approval');
  assert.equal(scenario.requests.length, 1, '挂起期间不得执行任何工具');
  assert.equal(loadCheckpoint('t-approval').pendingToolCalls?.length, 2);

  const resumed = await scenario.send('t-approval', { resume: true });
  assert.deepEqual(resumed.types, ['tool_call', 'tool_result', 'thought', 'text', 'done']);
  assert.equal(resumed.events[0].data.status, 'approved_executing');
  assert.deepEqual(
    resumed.events[1].data.results.map((item: any) => item.id),
    ['call_log', 'call_restart']
  );
  assert.match(resumed.events[1].data.results[1].result, /SUCCESS/);
  assert.equal(resumed.events[4].data.status, 'completed');
  assert.equal(loadCheckpoint('t-approval').pendingToolCalls, null);
  assert.deepEqual(scenario.violations, []);

  const answeredIds = scenario.requests[1].messages
    .filter((message: any) => message.role === 'tool')
    .map((message: any) => message.tool_call_id);
  assert.deepEqual(answeredIds.sort(), ['call_log', 'call_restart']);
});

test('拒绝审批：整批回填拒绝结论，并交回模型解释', async () => {
  const scenario = setup([
    { kind: 'tool_calls', calls: [call('call_r', 'restart_service', { service_name: 'order-service', reason: 'OOM' })] },
    { kind: 'text', content: '已取消重启，建议先调整堆内存参数再观察。' }
  ]);

  await scenario.send('t-reject', { message: '重启 order-service' });
  const resumed = await scenario.send('t-reject', { resume: false });

  assert.deepEqual(resumed.types, ['tool_result', 'thought', 'text', 'done']);
  assert.match(resumed.events[0].data.results[0].result, /拒绝/);
  assert.equal(resumed.events[3].data.status, 'completed');
  assert.deepEqual(scenario.violations, []);
});

test('没有待审批操作时 resume 显式报错，且不触发模型调用', async () => {
  const scenario = setup([{ kind: 'text', content: '不应被调用' }]);

  const result = await scenario.send('t-none', { resume: true });

  assert.deepEqual(result.types, ['error', 'done']);
  assert.equal(result.events[0].data.code, 'no_pending_approval');
  assert.equal(result.events[1].data.status, 'no_pending_approval');
  assert.equal(result.ended, true);
  assert.equal(scenario.requests.length, 0);
});

test('待审批期间继续对话被拒绝，状态机不错位', async () => {
  const scenario = setup([
    { kind: 'tool_calls', calls: [call('call_wait', 'restart_service', { service_name: 'order-service', reason: 'OOM' })] }
  ]);

  await scenario.send('t-busy', { message: '重启 order-service' });
  const second = await scenario.send('t-busy', { message: '顺便看下别的服务' });

  assert.deepEqual(second.types, ['error', 'done']);
  assert.equal(second.events[0].data.code, 'invalid_request');
  assert.equal(scenario.requests.length, 1);
});

test('防死循环熔断：超步上限后仍发 error + done', async () => {
  const scenario = setup([{ kind: 'tool_calls', calls: [call('call_loop', 'read_server_log', { service_name: 'order-service' })] }], {
    repeatLast: true
  });

  const result = await scenario.send('t-fuse', { message: '一直查下去' });

  const last = result.events.slice(-2);
  assert.equal(last[0].type, 'error');
  assert.equal(last[0].data.code, 'fuse_tripped');
  assert.equal(last[1].type, 'done');
  assert.equal(last[1].data.status, 'fuse_tripped');
  assert.equal(result.events.filter((event) => event.type === 'thought').length, 5);
  assert.equal(result.ended, true);
  assert.deepEqual(scenario.violations, []);
});

test('坏 checkpoint 自愈：隔离坏文件后正常对话（P0-3 回归）', async () => {
  const scenario = setup([{ kind: 'text', content: '已恢复会话。' }]);
  const dir = process.env.AEGIS_CHECKPOINT_DIR as string;
  fs.writeFileSync(path.join(dir, 't-corrupt.json'), '{"threadId":"t-corrupt","messages":[{"role":"user"', 'utf-8');

  const result = await scenario.send('t-corrupt', { message: '排查 order-service' });

  assert.deepEqual(result.types, ['thought', 'text', 'done']);
  assert.equal(result.events[2].data.status, 'completed');
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('t-corrupt.json.corrupt-')), '坏文件应被隔离');
});

test('上游异常：转译为自然语言并以 done(failed) 收尾', async () => {
  const scenario = setup([{ kind: 'text', content: '不应被调用' }], {
    failAt: 1,
    failWith: Object.assign(new Error('Service Unavailable'), { status: 503 })
  });

  const result = await scenario.send('t-upstream', { message: '排查 order-service' });

  assert.deepEqual(result.types, ['thought', 'error', 'done']);
  assert.equal(result.events[1].data.code, 'upstream_error');
  assert.match(result.events[1].data.message, /暂时不可用|503/);
  assert.equal(result.events[2].data.status, 'failed');
  assert.equal(result.ended, true);
});

test('多轮往返：历史压缩后仍可继续对话且序列合法（P0-2 回归）', async () => {
  const script: ScriptedReply[] = [];
  for (let index = 1; index <= 4; index++) {
    script.push({ kind: 'tool_calls', calls: [call(`c${index}`, 'read_server_log', { service_name: 'order-service' })] });
    script.push({ kind: 'text', content: `第 ${index} 轮结论` });
  }

  const scenario = setup(script);
  for (let round = 1; round <= 4; round++) {
    const result = await scenario.send('t-long', { message: `第 ${round} 次排查` });
    assert.equal(result.events[result.events.length - 1].data.status, 'completed');
  }

  assert.deepEqual(scenario.violations, [], '压缩后不得出现孤儿 tool 消息');
  const state = loadCheckpoint('t-long');
  assert.ok(state.summary.length > 0, '长会话应产生压缩摘要');
  assert.ok(state.messages.length <= 10, `压缩后消息数应回落，实际 ${state.messages.length}`);
});