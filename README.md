# AegisFlow

面向企业私有化交付的 AI Agent 框架，解决通用聊天框在核心业务中「易死循环、权限失控、高危操作无审批、老系统难接入」的痛点。

> 项目定位、架构目标与协作红线见 [AGENTS.md](./AGENTS.md)；「现在做到哪」的唯一权威快照见其第 4 节。

## 架构

| 层 | 目录 | 状态 |
|---|---|---|
| 编排引擎 | `packages/agent-engine` | ✅ ReAct 循环 + 熔断、整批审批、断点自愈、分层上下文压缩 |
| 前端 GenUI | `apps/web-genui` | ✅ Next.js 14，SSE 事件流消费、整批审批卡 |
| MCP 工具集 | `packages/mcp-servers` | ✅ 标准 MCP stdio Server + 防呆工具（数据源仍是 mock） |
| Go 网关 | `services/go-gateway` | ✅ HMAC 鉴权（dev 模式固定身份）、限流、SSE 透传、CORS |
| 部署 | `deploy` | 🔶 `dev-adapter/` OneAPI 协议适配层（仅本地开发）；容器编排待建 |

引擎与工具集共用一份工具定义（`packages/mcp-servers/src/tools.ts`），前端与引擎共用七类 SSE 事件协议（`packages/agent-engine/src/protocol.ts`）。

## 快速开始

```bash
pnpm install

# 配置（填 ONEAPI_TOKEN；其余项已有可用默认值）
cp .env.example .env

# 一键启动四服务：适配层 4099 → 引擎 3001 → 网关 8080 → 前端 3000
./scripts/dev.sh start          # 后台启动
./scripts/dev.sh status         # 查看四服务健康状态
./scripts/dev.sh stop           # 停止
```

前端打开 http://localhost:3000 即可对话。

**关于适配层**：当前模型 `gpt-6.1-sol` 的 function calling 必须走 `/v1/responses`，而引擎发的是 `chat/completions`，所以本地开发经 `deploy/dev-adapter/` 做协议转换。若换用标准 OpenAI 兼容模型，可跳过适配层——把 `.env` 里引擎的 `OPENAI_BASE_URL` 直连模型端点即可。

引擎端点：`POST /api/chat`（对话）、`POST /api/resume`（审批回传），均经网关转发。

> 本仓库所在环境若注入了 `NODE_OPTIONS` 沙箱 shim，Next.js 会因工作区外 fs 拦截而 500；`scripts/dev.sh` 已用 `env -u NODE_OPTIONS` 处理。单独启动前端时需手动加此前缀。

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
- 网关 dev 模式固定身份 `dev-user/viewer`，会覆盖客户端伪造的 `uiContext` 身份字段；生产须设 `AEGIS_GATEWAY_SECRET` 开启 HMAC 鉴权，且不应以 dev 模式暴露到不可信网络。
- 限流为进程内存版，多实例部署需换 Redis 等共享存储。
- 真实浏览器点击交互尚未执行（前端逻辑层已由单测覆盖）。

阶段交接规格见 `.workbuddy/task-*.md`，工作日志见 `.workbuddy/memory/`。
