import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { AEGIS_TOOL_DEFINITIONS, HIGH_RISK_TOOL_NAMES } from './tools.js';

/**
 * OpenAI function calling 的结构兼容类型。
 * 工具包不依赖 openai SDK，避免反向耦合；引擎侧把本类型直接赋给
 * OpenAI.Chat.Completions.ChatCompletionTool[]（字段形状完全一致）。
 */
export interface FunctionToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** 把 MCP 工具定义的 zod schema 转成 OpenAI function parameters（JSON Schema）。 */
export function toOpenAITools(): FunctionToolSpec[] {
  return AEGIS_TOOL_DEFINITIONS.map((tool) => {
    const json = zodToJsonSchema(z.object(tool.inputSchema), {
      target: 'openAi',
      $refStrategy: 'none'
    }) as Record<string, unknown>;
    return {
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: json
      }
    };
  });
}

export { HIGH_RISK_TOOL_NAMES as HIGH_RISK_TOOLS };
