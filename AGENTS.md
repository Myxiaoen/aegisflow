# AegisFlow 项目上下文与架构宪章

## 1. 开发者背景与转型目标
- **开发者定位**：6 年资深前端工程经验（熟悉 React/Vue/Monorepo/qiankun/SSE 协议及百度千帆大模型平台、DuMate 助手前端 GenUI 渲染），正在向**全栈型 AI Agent 工程师 / 企业级 FDE** 转型。
- **核心优势与边界**：精通前端交互协议消费与复杂业务交付，不走纯算法刷题路线；重点补齐**引擎侧状态机编排、MCP/CLI 工具语义治理、Go 高并发安全网关**。
- **开发节奏约束**：工作日仅晚间有 1–1.5 小时碎片时间，周末半天整合。所有模块必须遵循**最小可运行闭环（MVP）优先、高内聚低耦合、不搞过度设计**。

## 2. 核心架构分工
AegisFlow 面向企业私有化交付，解决通用聊天框在核心业务中“易死循环、权限失控、高危操作无审批、老系统难接入”的痛点：
- `apps/web-genui`：React/Next.js 前端，消费标准 SSE 事件流并按 `event.type` 渲染 GenUI 组件。
- `packages/agent-engine`：TypeScript 核心编排引擎（ReAct 循环、防死循环熔断、Checkpointer 断点持久化、分层上下文注入、滑动窗口压缩）。
- `packages/mcp-servers`：基于 `@modelcontextprotocol/sdk` 的防呆工具集（老系统 API/日志/数据库语义封装与报错转译）。
- `services/go-gateway`：Go (Gin + Redis) 代理网关（高并发 SSE 转发、Token 限流、语义缓存、RBAC 权限注入）。

## 3. 代码与协作红线（Claude Code / Cursor / OpenCode 必读）
1. **协议一致性**：前后端 SSE 交互严格遵守 `packages/agent-engine/src/protocol.ts` 定义的事件类型（`thought` / `tool_call` / `tool_result` / `approval_required` / `text` / `error` / `done`）。
2. **工具防呆设计**：所有工具的定义（description / 参数 schema / 执行逻辑 / 报错转译）必须写在 `@aegisflow/mcp-servers` 的 `src/tools.ts`，这是单一真相源；引擎 `tools.ts` 只做类型对齐，禁止在引擎侧复制或另写工具定义。`description` 必须写明调用前提与禁止猜测参数的约束；工具报错必须转译为自然语言动作指令，严禁直接抛原始堆栈给模型。
3. **上下文治理**：运行时必须通过 `context.ts` 拼装“静态人设 + UI 运行时环境 + 历史压缩摘要 + 近期原始对话”，防止长对话撑爆 Context Window。
4. **消息序列不变量**：任何一轮的 `assistant.tool_calls` 必须在紧随其后的 `tool` 消息里逐个回应。新增工具逻辑、调整压缩窗口或审批流程时，一律走 `messages.ts` 的 `normalizeToolSequence` / `dropTrailingUnansweredCalls` 与 `context.ts` 的 `pickCompactionCutoff` 收敛，禁止手写消息切片或只回填部分调用；审批以「整批」为单位挂起与恢复，批准或拒绝都对整批生效。
5. **断点自愈**：checkpoint 必须原子写入（tmp + rename），读到损坏文件要隔离（`.corrupt-<ts>`）并从空状态恢复，任何情况下不得让单个 `threadId` 因坏断点永久不可用。

## 4. 当前实现状态（进度台账）

> 最后更新：2026-11-28（Go 网关 MVP 落地，RBAC 安全债解除）。本节是「现在做到哪」的唯一权威快照，阶段结束必须同步，不允许停留在旧版本。

### 4.1 分层完成度

| 层 | 目录 | 状态 |
|---|---|---|
| 编排引擎 | `packages/agent-engine` | ✅ 可运行闭环（能力见 4.2），工具层已切换为消费 `@aegisflow/mcp-servers` |
| 前端 GenUI | `apps/web-genui` | 🟢 已落地并验证：`next build` 与 `tsc --noEmit` 在 `/tmp` 镜像通过（首屏 4.17 kB / First Load JS 91.5 kB）；生产服务 `GET /` 返回 200 且 SSR HTML 命中关键元素；零依赖单测 20 例通过。仅剩真实浏览器点击交互未执行。规格见 `.workbuddy/task-web-genui-mvp.md` |
| 工具集 | `packages/mcp-servers` | 🟢 已落地并验证：基于 `@modelcontextprotocol/sdk` v1.32.2 的 stdio MCP Server，两个防呆工具（`read_server_log` / `restart_service`），12 例单测通过；InMemoryTransport 协议测试 + 真实子进程 stdio 握手（`tools/list` / `tools/call`）均通过；引擎通过 workspace 依赖消费同一份工具定义。规格见 `.workbuddy/task-mcp-servers.md` |
| Go 网关 | `services/go-gateway` | 🟢 已落地并验证：Go 标准库 `net/http`（零外部依赖）+ HMAC token 鉴权 + 服务端 RBAC 注入（覆盖客户端伪造身份）+ 按用户内存限流 + SSE 逐块 flush 转发；24 例 Go 测试全绿，`go vet` 干净；真实链路 curl 验证 200/401/429/502 与逐块到达。规格见 `.workbuddy/task-go-gateway.md` |
| 部署 | `deploy` | ⬜ 空目录 |

### 4.2 引擎已具备的能力

1. ReAct 循环 + 防死循环熔断（默认 5 步，`MAX_AGENT_STEPS` 可覆盖）。
2. 整批 `tool_calls` 串行执行；批次内含高危工具时整批挂起，一次审批对整批生效，批准与拒绝都回填全部 `tool` 消息。
3. 分层上下文拼装（静态人设 + UI 现场 + 压缩摘要 + 近期原文）。
4. 滑动窗口压缩：`pickCompactionCutoff` 回退到非 `tool` 边界，永不切断调用与回复的配对。
5. 断点治理：原子写、损坏文件隔离自愈、旧 `pendingToolCall` 字段迁移、`AEGIS_CHECKPOINT_DIR` 可覆盖。
6. SSE 七类事件的可辨识联合载荷（`EventDataMap`）+ 15s 心跳 + `X-Accel-Buffering: no`。
7. 所有终止路径统一发 `done`：`completed` / `interrupted_for_approval` / `no_pending_approval` / `fuse_tripped` / `aborted` / `failed`。
8. 模型调用 60s 超时 + 1 次重试；客户端断开经 `AbortSignal` 取消推理；上游错误转译为自然语言动作指令。
9. 请求前置校验：`threadId` 白名单、`message` 非空、`approved` 必须布尔；待审批期间拒绝新对话，避免状态机错位。

### 4.2.1 MCP 工具集已具备的能力（packages/mcp-servers）

1. 工具定义单一真相源：description（含调用前提与禁止猜测约束）、zod 参数 schema、执行逻辑、报错转译全部在 `src/tools.ts`，引擎与 MCP Server 共用；引擎 `tools.ts` 仅做类型对齐，loop.ts 零改动。
2. 标准 MCP stdio Server（`src/stdio.ts`）：可被 Claude Code / Cursor / OpenCode 等外部客户端以 `node packages/mcp-servers/dist/stdio.js` 挂载；stdio 上不写 stdout 日志，诊断走 stderr。
3. 防呆护栏：服务名白名单（未知服务拒绝并引导用户确认）、必填参数由 zod 在 handler 前拦截、未知工具拒绝并禁止模型编造替代。
4. 报错转译：任何异常都转译为自然语言动作指令，绝不向模型或前端暴露原始堆栈。
5. OpenAI function calling 适配：`toOpenAITools()` 用 `zod-to-json-schema` 把 zod schema 转成 JSON Schema（`target: 'openAi'`），高危集合从定义派生，避免两处手工维护漂移。
6. 双通道验证：进程内 `InMemoryTransport` 协议测试（listTools/callTool）+ 真实子进程 stdio 握手冒烟，均通过。

### 4.2.2 Go 网关已具备的能力（services/go-gateway）

1. HMAC 轻量 token 鉴权：`v1.<payload>.<sig>`，stdlib `crypto/hmac` + `encoding/base64` 实现，不引 JWT 第三方库；验签 + `exp` 校验后才认身份，401 不透传引擎。
2. 服务端 RBAC 注入：从验签后的 token 取 `userId` / `userRole`，**覆盖**客户端请求体里的同名字段（客户端 body/header 伪造均无效）；`activePage` / `selectedResourceId` 作为 UI 现场保留。前端 `streamResume` 不传 uiContext 时网关自行构造。
3. 按用户维度固定窗口限流：内存 map + `sync.Mutex`，`AEGIS_RATE_LIMIT_PER_MIN` 可配（≤0 关闭），超限 429 + `Retry-After`，定时清理过期窗口。
4. SSE 透明转发：`/api/chat` 与 `/api/resume` 反向代理到引擎，逐块 4096B 读并立即 flush（实测事件间隔 0.300s 未被缓冲），`X-Accel-Buffering: no` 透传；客户端断开经 `r.Context()` 取消上游。
5. 错误分层：上游非 2xx 透传状态码与 JSON 错误体；引擎不可达返回 502（文案不暴露上游地址，细节写服务端日志）；无 token / 篡改 / 过期均 401。
6. dev 模式：`AEGIS_GATEWAY_SECRET` 未配置时固定开发身份并向 stderr 明确告警；生产必须设置密钥。

### 4.3 协议要点（前端按此消费）

- `tool_call`：`{ status: 'executing' | 'approved_executing', calls: [{ id, name, args }] }`
- `tool_result`：`{ results: [{ id, name, result }] }`
- `approval_required`：`{ calls: [{ id, name, args }], warning }`
- 其它：`thought { step?, message }`、`text { content }`、`error { code, message }`、`done { status }`

### 4.4 验证基线

```bash
# MCP 工具集（前置依赖，引擎命令会自动调用）
pnpm --filter @aegisflow/mcp-servers typecheck    # tsc --noEmit
pnpm --filter @aegisflow/mcp-servers test         # 12 例：防呆 9 + MCP 协议 3

# 引擎（任何环境；typecheck/test 自动先 build mcp-servers）
pnpm --filter @aegisflow/agent-engine typecheck   # tsc --noEmit
pnpm --filter @aegisflow/agent-engine test        # 26 例：单元 16 + 引擎行为 9 + HTTP 冒烟 1

# 前端（test 零依赖，任何环境；typecheck/build 需先在本机 macOS 安装依赖）
pnpm --filter @aegisflow/web-genui test           # 20 例：SSE 解析 8 + 状态归约 7 + client 5
pnpm --filter @aegisflow/web-genui typecheck
pnpm --filter @aegisflow/web-genui build

# Go 网关（本机 Go 1.24.8）
cd services/go-gateway && go test ./... && go vet ./...   # 24 例：鉴权 10 + 代理 8 + 限流 6
```

- 当前结果（2026-11-28 本机 macOS）：
  - MCP 工具集：12 通过 / 0 失败；真实子进程 stdio 握手 + `tools/list` + `tools/call` 冒烟通过。
  - 引擎：26 通过 / 0 失败（本机 loopback 正常，HTTP 冒烟真实执行；受限沙箱下会自动 skip 并改用跨进程 `curl`）。
  - 前端：零依赖单测 20 通过；`next build` 与 `tsc --noEmit` 在 `/tmp` 镜像通过，SSR `GET /` 返回 200。
  - Go 网关：24 通过 / 0 失败，`go vet` 无告警；真实链路 curl 验证：身份覆盖（伪造 attacker/admin → 引擎收到 real-user-007/viewer）、401（无 token / 篡改）、429 + `Retry-After: 60`、502、SSE 逐块到达（间隔 0.300s）。
- 改动协议、压缩窗口、审批语义或前端事件类型后，必须重跑对应命令并更新本节。

### 4.5 已知限制与技术债

- **RBAC 安全债已解除（2026-11-28）**：`uiContext` 的身份字段由网关从验签 token 注入并覆盖客户端值；但网关目前是 HMAC 共享密钥方案，**未接真实 SSO/OIDC**，也未配 TLS——生产接入前仍需这两项。
- 工具执行入口已独立为 MCP Server，但返回的数据仍是 mock（日志/重启），未接真实日志系统/配置中心；接真实系统时只需替换 `src/tools.ts` 各工具的 `execute` 内部，协议与防呆层不用动。
- MCP Server 已提供 stdio 挂载能力，但尚未配到 Claude Code / Cursor 的实际客户端配置中；网关目前只代理引擎 HTTP，不代理 MCP stdio。
- 前端 `typecheck`、`next build` 与浏览器手测尚未执行：受限环境缺少 react/next 原生依赖，安装会污染宿主 `node_modules`（禁令见 `.workbuddy/task-web-genui-mvp.md` 第 3 节）。
- `README.md` 与 `.env.example` 已补（引擎默认端口 3001；启动需 `OPENAI_API_KEY`，可选 `OPENAI_BASE_URL` / `MODEL_NAME` / `MAX_AGENT_STEPS` / `MODEL_TIMEOUT_MS` / `AEGIS_CHECKPOINT_DIR` / `PORT`）；git 已建本地基线 commit，`.workbuddy/` 文档入库，每阶段一 commit（见第 5 节）；`packages/*/dist` 为构建产物（已被 `.gitignore` 覆盖）。
- 无 GUI 的 Linux 沙箱里 `tsx` 的 esbuild 二进制平台不匹配，验证需走 `tsc` + `node`；本机 macOS 正常。

## 5. 文档维护约定（协作必读）

- 每个阶段结束（新增能力、修复缺陷、协议或审批语义变更）必须同时完成四件事：更新第 4 节（含「最后更新」日期）、在 `.workbuddy/memory/<YYYY-MM-DD>.md` 追加工作日志、更新 `.workbuddy/task-*.md` 里的计划与证据、**在本地生成一个 commit**。
- **本地 commit 约定**：每阶段收尾、上述文档三件套同步完成后，立即 `git add` + `git commit`（仅本地，不 push）；`.workbuddy/` 工作日志与任务文档一并入库，便于回看每个阶段的完整上下文。一个阶段对应一个 commit，不把多个阶段攒在一起；commit message 用 `阶段: 简述` 前缀（如 `引擎: 加固消息序列与断点自愈`、`工具集: 落地 MCP stdio Server`）。禁止 `git add -A` 盲加——提交前核对 `git status`，确保 `node_modules/`、`dist/`、`dist-test/`、`.next/`、`.env` 未被纳入（均已由 `.gitignore` 覆盖）。
- 第 2 节描述**目标**，第 4 节描述**现状**；两者冲突时以第 4 节为准，并修正第 2 节的表述。禁止只改代码不改文档。
- 协议变更必须同时改 `src/protocol.ts` 与 4.3 节，否则视为未完成。
