import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/server.js';

/**
 * 用 SDK 的 InMemoryTransport 真实跑一遍 MCP 协议握手与调用，
 * 验证 stdio server 暴露的工具描述/schema 对外部客户端确实可用。
 */
async function withClient(run: (client: Client) => Promise<void>): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'aegisflow-test-client', version: '0.1.0' });
  const server = createMcpServer();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test('MCP 协议：客户端能列出两个工具且带防呆描述', async () => {
  await withClient(async (client) => {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 2);
    const read = tools.find((tool) => tool.name === 'read_server_log');
    assert.ok(read);
    assert.match(read!.description ?? '', /调用前提/);
    assert.equal((read!.inputSchema as Record<string, any>).required?.[0], 'service_name');
  });
});

test('MCP 协议：客户端调用读日志拿到结构化文本', async () => {
  await withClient(async (client) => {
    const result = await client.callTool({
      name: 'read_server_log',
      arguments: { service_name: 'pay-service' }
    });
    assert.notEqual(result.isError, true);
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.equal(JSON.parse(text).service, 'pay-service');
  });
});

test('MCP 协议：高危参数缺失时 isError=true，转译文案不含堆栈', async () => {
  await withClient(async (client) => {
    const result = await client.callTool({
      name: 'read_server_log',
      arguments: { service_name: 'made-up-service' }
    });
    assert.equal(result.isError, true);
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /不在已知服务清单/);
    assert.doesNotMatch(text, /at .*:\d+:\d+/);
  });
});
