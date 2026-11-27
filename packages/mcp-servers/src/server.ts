import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AEGIS_TOOL_DEFINITIONS, executeAegisTool } from './tools.js';

/**
 * 构造 MCP Server，供 stdio 与进程内测试复用。
 * 工具描述、参数 schema、执行逻辑全部来自 tools.ts（单一真相源）。
 */
export function createMcpServer(): McpServer {
  const server = new McpServer(
    { name: 'aegisflow-ops', version: '0.1.0' },
    { capabilities: { tools: {} } }
  );

  for (const tool of AEGIS_TOOL_DEFINITIONS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations
      },
      async (args: Record<string, unknown>) => {
        const content = await executeAegisTool(tool.name, args);
        // 错误转译后仍以文本返回，isError 让客户端能区分"工具拒绝执行"与"执行成功"
        const needsConfirmation = /失败|校验失败|缺失|不在已知服务清单|未注册/.test(content);
        return {
          content: [{ type: 'text' as const, text: content }],
          isError: needsConfirmation
        };
      }
    );
  }

  return server;
}
