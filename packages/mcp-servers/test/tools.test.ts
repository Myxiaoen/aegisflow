import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  AEGIS_TOOL_DEFINITIONS,
  HIGH_RISK_TOOLS,
  executeAegisTool,
  toOpenAITools
} from '../src/index.js';

test('工具定义：两个工具，高危集合只包含 restart_service', () => {
  assert.deepEqual(
    AEGIS_TOOL_DEFINITIONS.map((tool) => tool.name),
    ['read_server_log', 'restart_service']
  );
  assert.deepEqual([...HIGH_RISK_TOOLS], ['restart_service']);
});

test('防呆：description 写明调用前提与禁止猜测', () => {
  for (const tool of AEGIS_TOOL_DEFINITIONS) {
    assert.match(tool.description, /调用前提/, `${tool.name} 缺少调用前提`);
    assert.match(tool.description, /严禁|不要|禁止/, `${tool.name} 缺少禁止猜测约束`);
  }
});

test('防呆：未知服务名不会执行，返回自然语言并要求用户确认', async () => {
  const result = await executeAegisTool('read_server_log', { service_name: 'invented-service' });
  assert.match(result, /不在已知服务清单/);
  assert.match(result, /(向|让)用户确认/);
  assert.doesNotMatch(result, /at .*:\d+:\d+/); // 无原始堆栈
});

test('防呆：缺少 service_name 时拒绝猜测', async () => {
  const result = await executeAegisTool('read_server_log', {});
  assert.match(result, /工具参数校验失败|未提供 service_name/);
  assert.match(result, /严禁猜测|切勿编造或猜测/);
});

test('防呆：重启缺少 reason 时拒绝，要求补齐后重新提请审批', async () => {
  const result = await executeAegisTool('restart_service', { service_name: 'order-service' });
  assert.match(result, /工具参数校验失败|参数不完整/);
  assert.match(result, /reason/);
});

test('正常路径：读日志返回结构化 JSON 且包含服务名', async () => {
  const result = await executeAegisTool('read_server_log', { service_name: 'order-service' });
  const parsed = JSON.parse(result);
  assert.equal(parsed.service, 'order-service');
  assert.equal(parsed.status, 'ERROR');
  assert.ok(Array.isArray(parsed.recent_logs) && parsed.recent_logs.length > 0);
});

test('正常路径：重启返回成功结果（审批由引擎层负责）', async () => {
  const result = await executeAegisTool('restart_service', {
    service_name: 'order-service',
    reason: '日志显示 Java heap space OOM'
  });
  const parsed = JSON.parse(result);
  assert.equal(parsed.result, 'SUCCESS');
  assert.match(parsed.message, /order-service/);
});

test('未知工具：明确提示未注册，禁止模型编造替代工具', async () => {
  const result = await executeAegisTool('delete_database', {});
  assert.match(result, /未注册/);
  assert.match(result, /不要编造/);
});

test('引擎适配：OpenAI 工具 schema 形状完整', () => {
  const tools = toOpenAITools();
  assert.equal(tools.length, 2);
  for (const tool of tools) {
    assert.equal(tool.type, 'function');
    assert.ok(tool.function.name);
    assert.ok(tool.function.description.includes('调用前提'));
    assert.equal(tool.function.parameters.type, 'object');
    assert.ok(Array.isArray(tool.function.parameters.required));
  }
  const restart = tools.find((tool) => tool.function.name === 'restart_service');
  assert.deepEqual(Object.keys((restart!.function.parameters.properties as Record<string, unknown>)).sort(), [
    'reason',
    'service_name'
  ]);
});
