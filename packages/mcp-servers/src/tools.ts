import { z } from 'zod';

/**
 * 工具契约的单一真相源。
 *
 * 三层共用同一份定义：
 *   1. MCP Server（stdio）用它注册标准工具，供 Claude Code / Cursor 等外部客户端连接；
 *   2. agent-engine 用它生成 OpenAI function tools；
 *   3. agent-engine 用它执行调用并拿到转译后的自然语言结果。
 *
 * 红线（AGENTS.md 第 3 节第 2 条）：
 *   - description 必须写明调用前提与"禁止猜测参数"；
 *   - 工具报错一律转译为自然语言动作指令，绝不向模型抛原始堆栈；
 *   - 只读 / 高危属性在 annotations 与 highRisk 集合里各声明一次，保持一致。
 */

/** 工具执行结果：始终是一段给模型读的自然语言，error=true 表示需要模型换一种做法 */
export interface ToolExecution {
  content: string;
  isError: boolean;
}

export interface AegisToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    title: string;
  };
  highRisk: boolean;
  execute: (args: Record<string, unknown>) => ToolExecution | Promise<ToolExecution>;
}

const serviceName = z
  .string()
  .min(1, 'service_name 不能为空')
  .describe('服务名称，例如 order-service。必须从 UI 现场或用户提供的信息中取得，严禁猜测。');

/** 已知服务白名单：模型猜出来的服务名在这里会被挡住，而不是绕过审批去操作 */
const KNOWN_SERVICES = new Set(['order-service', 'pay-service', 'user-service', 'gateway-service']);

function logExecution(args: Record<string, unknown>): ToolExecution {
  const raw = args.service_name;
  if (typeof raw !== 'string' || raw.trim() === '') {
    return {
      content: '参数缺失：未提供 service_name。请向用户确认具体服务名称，切勿编造或猜测。',
      isError: true
    };
  }
  const service = raw.trim();
  if (!KNOWN_SERVICES.has(service)) {
    return {
      content: `服务 ${service} 不在已知服务清单中。已知服务：${[...KNOWN_SERVICES].join('、')}。请让用户确认服务名，不要自行猜测或改用其它名称。`,
      isError: true
    };
  }
  // 目前仍是 mock 数据源（AGENTS.md 4.5 技术债）：接真实日志系统时只需替换本函数内部。
  return {
    content: JSON.stringify({
      service,
      status: 'ERROR',
      recent_logs: [
        `[2026-11-26 10:12:01] ERROR OutOfMemoryError: Java heap space in ${service}`,
        '[2026-11-26 10:12:05] WARN Connection pool exhausted, service unresponsive'
      ]
    }),
    isError: false
  };
}

function restartExecution(args: Record<string, unknown>): ToolExecution {
  const service = args.service_name;
  const reason = args.reason;
  if (typeof service !== 'string' || service.trim() === '' || typeof reason !== 'string' || reason.trim() === '') {
    return {
      content: '参数不完整：重启必须同时提供 service_name 与基于日志分析的 reason。请补齐后重新提请审批，不要猜测。',
      isError: true
    };
  }
  // 此处是 mock 执行；高危属性由 highRisk 触发引擎的整批人工审批护栏。
  return {
    content: JSON.stringify({
      service: service.trim(),
      result: 'SUCCESS',
      message: `服务 ${service.trim()} 已完成滚动重启，健康检查通过。`
    }),
    isError: false
  };
}

export const AEGIS_TOOL_DEFINITIONS: AegisToolDefinition[] = [
  {
    name: 'read_server_log',
    title: '读取服务错误日志',
    description:
      '读取指定微服务的最近错误日志（只读安全操作）。调用前提：必须先从用户描述或 UI 现场明确服务名称；严禁随意编造不存在的服务名，未知服务请向用户确认。',
    inputSchema: { service_name: serviceName },
    annotations: { readOnlyHint: true, destructiveHint: false, title: '读取服务错误日志' },
    highRisk: false,
    execute: logExecution
  },
  {
    name: 'restart_service',
    title: '重启微服务',
    description:
      '重启指定微服务（高危生产写操作，引擎会自动挂起等待人工审批）。调用前提：必须先用 read_server_log 拿到日志证据，且 reason 必须基于日志分析得出；严禁在没有证据时猜测服务名或理由。',
    inputSchema: {
      service_name: serviceName,
      reason: z.string().min(1, 'reason 不能为空').describe('基于日志分析得出的重启原因，禁止编造。')
    },
    annotations: { readOnlyHint: false, destructiveHint: true, title: '重启微服务' },
    highRisk: true,
    execute: restartExecution
  }
];

/** 与引擎共用的高危集合：定义变更时自动派生，避免两处手工维护漂移 */
export const HIGH_RISK_TOOL_NAMES = new Set(
  AEGIS_TOOL_DEFINITIONS.filter((tool) => tool.highRisk).map((tool) => tool.name)
);

/**
 * 进程内执行入口。引擎通过它调用工具，无需启动子进程；
 * 外部 MCP 客户端则走 stdio server，二者共用定义与 handler。
 */
export async function executeAegisTool(name: string, args: Record<string, unknown>): Promise<string> {
  const tool = AEGIS_TOOL_DEFINITIONS.find((item) => item.name === name);
  if (!tool) {
    return `系统提示：工具 ${name} 未注册，请勿重复调用该工具，也不要编造其它工具名。`;
  }
  try {
    const parsed = tool.inputSchema
      ? (z.object(tool.inputSchema).safeParse(args))
      : null;
    if (parsed && !parsed.success) {
      const detail = parsed.error.issues.map((issue) => `${issue.path.join('.') || '参数'}：${issue.message}`).join('；');
      return `工具参数校验失败（${detail}）。请向用户确认后重新生成合法参数，严禁猜测。`;
    }
    const outcome = await tool.execute(parsed ? parsed.data : args);
    return outcome.content;
  } catch (err: any) {
    // 错误转译层：绝不向模型暴露原始异常堆栈
    return `工具执行失败（${err?.message || '未知错误'}）。请勿死循环重试，直接向用户说明当前无法获取结果，并提供可手动排查的路径。`;
  }
}
