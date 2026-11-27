# AegisFlow

面向企业私有化交付的 AI Agent 框架，解决通用聊天框在核心业务中「易死循环、权限失控、高危操作无审批、老系统难接入」的痛点。

> 项目定位、架构目标与协作红线见 [AGENTS.md](./AGENTS.md)；「现在做到哪」的唯一权威快照见其第 4 节。

## 架构

| 层 | 目录 | 状态 |
|---|---|---|
| 编排引擎 | `packages/agent-engine` | ✅ ReAct 循环 + 熔断、整批审批、断点自愈、分层上下文压缩 |
| 前端 GenUI | `apps/web-genui` | ✅ Next.js 14，SSE 事件流消费、整批审批卡 |
| MCP 工具集 | `packages/mcp-servers` | ✅ 标准 MCP stdio Server + 防呆工具（数据源仍是 mock） |
| Go 网关 | `services/go-gateway` | ⬜ 待建（RBAC / 限流 / 语义缓存） |
| 部署 | `deploy` | ⬜ 待建 |

引擎与工具集共用一份工具定义（`packages/mcp-servers/src/tools.ts`），前端与引擎共用七类 SSE 事件协议（`packages/agent-engine/src/protocol.ts`）。

## 快速开始

```bash
pnpm install

# 配置模型
cp .env.example .env
# 编辑 .env 填入 OPENAI_API_KEY（兼容 OpenAI 协议的端点可改 OPENAI_BASE_URL / MODEL_NAME）

# 启动引擎（http://localhost:3001）
pnpm --filter @aegisflow/agent-engine dev
```

引擎端点：`POST /api/chat`（对话）、`POST /api/resume`（审批回传）。

## 把工具集挂到 MCP 客户端

```bash
# Claude Code
claude mcp add aegisflow-ops -- node packages/mcp-servers/dist/stdio.js
```

Cursor / OpenCode 等客户端按各自 MCP stdio 配置方式指向同一路径即可。先 `pnpm --filter @aegisflow/mcp-servers build` 生成 `dist/`。

## 验证

```bash
pnpm --filter @aegisflow/mcp-servers typecheck   # 工具集类型检查
pnpm --filter @aegisflow/mcp-servers test        # 12 例（防呆 + MCP 协议）
pnpm --filter @aegisflow/agent-engine typecheck  # 引擎类型检查
pnpm --filter @aegisflow/agent-engine test       # 26 例（单元 + 行为 + HTTP 冒烟）
pnpm --filter @aegisflow/web-genui test          # 20 例零依赖单测
```

前端的 `typecheck` / `build` 需在本机 macOS 装依赖；受限环境禁止对其安装 Next（会污染宿主 `node_modules`），详见 `.workbuddy/task-web-genui-mvp.md` 第 3 节。

## 已知限制

- 工具返回的是 mock 数据，未接真实日志系统 / 配置中心。
- `uiContext` 由客户端请求体直接提供并注入 system prompt；Go 网关 RBAC 落地前，引擎不得暴露到不可信网络。
- 真实浏览器点击交互尚未执行（前端逻辑层已由单测覆盖）。

阶段交接规格见 `.workbuddy/task-*.md`，工作日志见 `.workbuddy/memory/`。
