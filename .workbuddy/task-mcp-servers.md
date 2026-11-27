# MCP 工具集落地规格与证据（可交接）

> 读者：接手实现的开发者或其他 agent。不需要本会话上下文。
> 先读 `AGENTS.md` 第 2、3、4 节（目标 / 红线 / 现状台账），本文件记录本阶段的落地内容、验证证据与后续待办。

## 1. 目标与范围

把四层架构里空着的「工具集」层补上，并让引擎从内置 mock 切换为消费统一工具定义。

**已完成**：引擎工具调用 → `@aegisflow/mcp-servers` 单一真相源；标准 MCP stdio Server 可被外部客户端挂载。

范围内：两个防呆工具（`read_server_log` / `restart_service`）、MCP stdio Server、OpenAI function calling 适配、报错转译、双通道验证。
范围外（本阶段不做）：接真实日志系统/配置中心、Go 网关 RBAC、把 MCP Server 配到具体客户端、新增更多运维工具。

## 2. 关键设计决策

1. **单一真相源**：`src/tools.ts` 的 `AEGIS_TOOL_DEFINITIONS` 同时被三处消费——MCP Server 注册、OpenAI function tools 生成、引擎执行。引擎 `packages/agent-engine/src/tools.ts` 只剩类型对齐（三个导出签名 `AGENT_TOOLS` / `HIGH_RISK_TOOLS` / `executeTool` 完全不变），`loop.ts` 零改动，26 例引擎测试无需重写。
2. **传输方式**：stdio。客户端配置示例（Claude Code）：`claude mcp add aegisflow-ops -- node packages/mcp-servers/dist/stdio.js`。stdio 上禁止 `console.log`，诊断写 stderr。
3. **schema 转换**：工具参数用 zod 定义；`toOpenAITools()` 通过 `zod-to-json-schema`（SDK 传递依赖，已显式声明为直接依赖）转 JSON Schema，`target: 'openAi'`。高危集合从定义派生（`HIGH_RISK_TOOL_NAMES`），不手工维护两份。
4. **防呆分层**：zod 校验在 handler 之前拦截缺参；handler 内再做服务名白名单校验（防模型编造）；未知工具直接拒绝；所有异常转译为自然语言动作指令，不抛堆栈。
5. **构建顺序**：mcp-servers 的 `main/types` 指向 `dist/`，引擎的 `pretypecheck` / `pretest` / `build` 都会先 `pnpm --filter @aegisflow/mcp-servers build`，所以台账里的验证命令可直接跑。

## 3. 文件清单

```
packages/mcp-servers/
├── package.json                  # @aegisflow/mcp-servers，依赖 SDK/zod/zod-to-json-schema
├── tsconfig.json                 # build → dist/
├── tsconfig.test.json            # pretest 编译 → dist-test/
├── src/
│   ├── tools.ts                  # ★ 单一真相源：定义 + handler + 报错转译
│   ├── server.ts                 # createMcpServer()，注册工具
│   ├── stdio.ts                  # MCP stdio 入口
│   ├── adapters.ts               # zod → OpenAI JSON Schema
│   └── index.ts                  # 公共导出
└── test/
    ├── tools.test.ts             # 9 例防呆与适配
    └── protocol.test.ts          # 3 例 MCP 协议（InMemoryTransport）
packages/agent-engine/
├── package.json                  # 新增 workspace 依赖 + 前置构建脚本
└── src/tools.ts                  # 改为薄适配层（签名不变）
```

## 4. 验收清单（全部已通过）

- [x] `pnpm --filter @aegisflow/mcp-servers typecheck` exit 0
- [x] `pnpm --filter @aegisflow/mcp-servers test` 12/12
- [x] `pnpm --filter @aegisflow/agent-engine typecheck` exit 0（含前置构建）
- [x] `pnpm --filter @aegisflow/agent-engine test` 26/26（消息序列不变量未受影响）
- [x] 真实子进程 stdio：`initialize` → `tools/list` 返回 `read_server_log,restart_service` → `tools/call` 返回结构化日志
- [x] 引擎不再内置工具定义，三处消费同一份真相源

## 5. 环境注意

- pnpm 10 默认忽略 esbuild 构建脚本（提示 `Ignored build scripts: esbuild@0.28.2`）；本包验证走 `tsc` + `node`，不依赖 esbuild 二进制，`dev` 脚本用的 `tsx` 若异常可 `pnpm approve-builds` 处理。
- 受限/非 macOS 环境：不要对 `apps/web-genui` 装依赖（Next SWC 二进制污染，见 `task-web-genui-mvp.md` 第 3 节）；MCP 包与引擎无原生依赖，可正常安装验证。

## 6. 后续待办

- 接真实日志系统/配置中心：替换 `src/tools.ts` 各 `execute` 内部。
- 把 MCP Server 配到 Claude Code / Cursor 的实际客户端配置。
- Go 网关（RBAC / 限流 / 语义缓存）落地后，MCP Server 的挂载走网关鉴权，不走裸 stdio。
- 新增运维工具时：只改 `AEGIS_TOOL_DEFINITIONS`，并在 `test/tools.test.ts` 补防呆用例；高危工具自动进 `HIGH_RISK_TOOLS`，引擎审批护栏自动生效。
