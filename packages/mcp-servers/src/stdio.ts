import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './server.js';

/**
 * MCP stdio 入口：供 Claude Code / Cursor / OpenCode 等客户端以标准 MCP 协议挂载。
 *
 * 客户端配置示例（Claude Code）：
 *   claude mcp add aegisflow-ops -- node packages/mcp-servers/dist/stdio.js
 *
 * 注意：stdio 上禁止任何 console.log —— 协议帧会被污染。诊断信息一律写 stderr。
 */
async function main(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write('[aegisflow-ops] MCP server ready on stdio\n');
}

main().catch((err) => {
  process.stderr.write(`[aegisflow-ops] failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
