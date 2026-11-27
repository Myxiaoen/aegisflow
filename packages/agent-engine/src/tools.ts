import type OpenAI from 'openai';
import {
  executeAegisTool,
  toOpenAITools,
  HIGH_RISK_TOOLS as MCP_HIGH_RISK_TOOLS
} from '@aegisflow/mcp-servers';

/**
 * 引擎与工具层的适配边界。
 *
 * 工具的 description / 参数 schema / 执行逻辑 / 报错转译统一由
 * @aegisflow/mcp-servers 定义（AGENTS.md 第 3 节红线 2）。
 * 本文件只做类型对齐，保持三个导出签名不变，loop.ts 与既有测试无需改动；
 * 同一个 MCP Server 也可被 Claude Code / Cursor 等外部客户端直接挂载。
 */

export const AGENT_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = toOpenAITools() as OpenAI.Chat.Completions.ChatCompletionTool[];

export const HIGH_RISK_TOOLS: Set<string> = MCP_HIGH_RISK_TOOLS as Set<string>;

export async function executeTool(name: string, args: Record<string, any>): Promise<string> {
  return executeAegisTool(name, args);
}
