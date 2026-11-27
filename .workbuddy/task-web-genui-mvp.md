# web-genui MVP 执行规格（可交接）

> 读者：接手实现的开发者或其他 agent。**不需要**本会话上下文。
> 先读 `AGENTS.md` 第 2、3、4 节（目标 / 红线 / 现状台账），本文件只描述「下一步怎么落地」。

## 1. 目标与范围

把四层架构里空着的前端层补上，打通最小闭环：

**浏览器输入 → `POST /api/chat` → 引擎 SSE 流 → GenUI 卡片渲染 → 遇到高危批次展示整批审批卡 → `POST /api/resume` 回传布尔值 → 模型继续解释 → `done` 收尾。**

范围内：单页对话界面、SSE 增量消费、七类事件渲染、整批审批卡、`threadId` 持久化、错误与收尾状态、可中止的在途请求。

范围外（本阶段不做）：登录与 RBAC、多会话列表、Markdown 富文本、真实工具（引擎侧仍是 mock）、Go 网关、部署与镜像。

## 2. 技术选型（已定，不要改）

- Next.js App Router + TypeScript + React，目录 `apps/web-genui`，包名 `@aegisflow/web-genui`。
- 不引入 UI 组件库、状态管理库、CSS 框架；样式用全局 CSS + 少量内联类名。
- 不引入 SSE 第三方库：`EventSource` 只支持 GET，而引擎是 POST，必须用 `fetch` + `ReadableStream` 自己解析。
- 理由：与 `AGENTS.md` 第 2 节目标一致，且符合「MVP 优先、低耦合、不搞过度设计」。

## 3. 环境禁令（违反会破坏开发者的机器，务必先读）

1. **禁止在受限/非 macOS 环境对 `apps/web-genui` 执行 `pnpm install` / `npm install`。**
   Next 依赖平台原生的 SWC 二进制。在 Linux 沙箱安装会把 linux 版二进制写进挂载的 `node_modules`，回到 macOS 后 `next` 直接崩溃，只能重装修复。
2. 允许的验证方式，按环境选：
   - **本机 macOS**：`pnpm install` + `pnpm --filter @aegisflow/web-genui build`（唯一能验证 Next 构建的路径）。
   - **受限环境**：只做零依赖验证——用 `tsconfig.test.json` 只编译 `lib/**` 与 `test/**`，再 `node --test`。此路径不触碰 React/Next 类型。
   - 若确实要在受限环境验证 Next 构建，必须把源码复制到 `/tmp` 的镜像目录，在那里安装，**不得写入仓库的 `node_modules`**。
3. 不得修改 `packages/agent-engine` 的协议载荷。确需变更时，先改 `src/protocol.ts` 与 `AGENTS.md` 4.3 节，再改前端。
4. 不得提交 `node_modules`、`.next`、`dist-test`。

## 4. 协议契约（前端按此消费，不要自行发明字段）

两个端点，均为 `POST`、`Content-Type: application/json`、响应为 `text/event-stream`：

```jsonc
// 对话
POST /api/chat    { threadId: string, message: string, uiContext?: { userId?, userRole?, activePage?, selectedResourceId? } }
// 审批恢复
POST /api/resume  { threadId: string, approved: boolean }   // 必须是布尔值，字符串会被 400 拒绝
```

事件信封（每张贴为 `event: <type>` + `data: <json>`）：

```ts
interface EventEnvelope<T, D> { threadId: string; type: T; data: D; timestamp: number }
```

| type | data 形状 | 说明 |
|---|---|---|
| `thought` | `{ step?: number, message: string }` | `step` 可能缺失（如压缩提示），不要假设存在 |
| `tool_call` | `{ status: 'executing' \| 'approved_executing', calls: [{ id, name, args }] }` | **整批**，一次可能多个调用 |
| `tool_result` | `{ results: [{ id, name, result }] }` | **整批**，与 `calls` 按 `id` 对应 |
| `approval_required` | `{ calls: [{ id, name, args }], warning: string }` | **整批**挂起，一次审批覆盖全部调用 |
| `text` | `{ content: string }` | 模型最终答复 |
| `error` | `{ code: 'invalid_request' \| 'no_pending_approval' \| 'upstream_error' \| 'fuse_tripped' \| 'aborted', message: string }` | 必须展示给用户 |
| `done` | `{ status: 'completed' \| 'interrupted_for_approval' \| 'no_pending_approval' \| 'fuse_tripped' \| 'aborted' \| 'failed' }` | **每条流必定以 done 收尾**，前端据此解除 loading |

解析注意：

- 流里可能有心跳注释行 `: ping`，必须忽略。
- 事件以空行分隔；一次 `read()` 可能拿到半个事件或数个事件，必须做增量缓冲。
- 引擎在 `done` 之后关闭连接；不要依赖 `close` 判断成功。

## 5. 文件清单与职责

```
apps/web-genui/
  package.json            # @aegisflow/web-genui；scripts: dev/build/start/typecheck/test
  next.config.mjs         # 必须配置 resolve.extensionAlias（'.js' → ['.ts','.tsx','.js']），否则 webpack 找不到 .js 后缀的 TS 模块
  tsconfig.json           # Next 应用类型检查（依赖 react/next 类型）
  tsconfig.test.json      # 仅 lib/** + test/**，零 react/next 依赖
  app/layout.tsx          # 根布局，引入 globals.css
  app/page.tsx            # "use client"，挂载 <ChatPanel />
  app/globals.css         # 全部样式
  lib/protocol.ts         # 与引擎 protocol.ts 对齐的事件类型（复制，注明同步要求）
  lib/sse.ts              # 纯函数 createSSEParser()：增量文本 → 事件数组
  lib/reducer.ts          # 纯函数 reduceEvent(state, event)：事件 → 卡片列表 + 状态
  lib/engineClient.ts     # fetch + 解析器 + AbortSignal，支持注入 fetch 便于测试
  components/ChatPanel.tsx    # 输入框、发送/停止、卡片列表、审批卡挂载
  components/EventCard.tsx    # thought / tool_call / tool_result / text / error 卡片
  components/ApprovalCard.tsx # 整批审批卡：列出全部 calls，批准/拒绝各一次
  test/sse.test.ts        # 解析器单测（零依赖）
  test/reducer.test.ts    # 归约单测（零依赖）
```

## 6. 交互与状态机（必须按此实现，否则与引擎校验冲突）

```
idle ──发送──> streaming ──approval_required──> awaiting_approval
                    │                                   │
                    │                           批准/拒绝（二选一，点后禁用）
                    └──────────done──────> idle <──streaming──┘
```

- `streaming` 与 `awaiting_approval` 期间禁用输入框；引擎在待审批时会拒绝新对话（返回 `invalid_request`），前端不应制造这种请求。
- `approval_required` 之后引擎仍会发一条 `done(interrupted_for_approval)`：此时**不要**退回 `idle`，必须停留在 `awaiting_approval`，否则输入框会被错误解锁，用户会撞上引擎侧的 `invalid_request`。
- 审批按钮点击后立即禁用，防止重复提交；`approved` 必须是布尔值，不能传字符串。
- 「停止」按钮通过 `AbortController` 中止在途请求，中止后本地状态回 `idle`。
- `threadId`：首次进入生成 `genui-<时间戳>`（必须匹配 `^[A-Za-z0-9_-]{1,64}$`），存 `localStorage`，刷新后沿用。
- 引擎地址：`process.env.NEXT_PUBLIC_ENGINE_BASE_URL ?? 'http://localhost:3001'`。

## 7. 验收清单（逐条判定，不要凭感觉）

- [ ] 零依赖单测通过：`pnpm --filter @aegisflow/web-genui test`
- [ ] 类型检查通过（macOS）：`pnpm --filter @aegisflow/web-genui typecheck`
- [ ] 构建通过（macOS）：`pnpm --filter @aegisflow/web-genui build`
- [ ] 手测 1：模型返回两个并行调用 → 出现 1 张 `tool_call` 卡（含 2 个调用）+ 1 张 `tool_result` 卡（含 2 个结果）
- [ ] 手测 2：批次含 `restart_service` → 出现审批卡，列出整批 2 个调用；批准后两个结果都返回
- [ ] 手测 3：拒绝后模型给出替代建议，界面不出现执行结果
- [ ] 手测 4：连续追问触发熔断 → 展示 `fuse_tripped` 错误，且 loading 解除
- [ ] 手测 5：刷新页面后同一 `threadId` 可继续对话
- [ ] 无浏览器 console 报错；前端代码里没有 `any` 承载事件载荷

## 8. 单测要求（受限环境也能跑，这是唯一的自动验证手段）

`sse.test.ts` 至少覆盖：单块多事件、事件跨 `read()` 分片（在 `data:` 中间切断）、`\r\n` 换行、`: ping` 注释行、不完整尾块保留到下一片、`data` 非 JSON 时不崩溃。

`reducer.test.ts` 至少覆盖：并行两调用、审批挂起状态、批准/拒绝后的状态流转、`error` + `done` 收尾回 `idle`、`done` 后禁止再追加卡片。

## 9. 已知边界

- 引擎已开 CORS（`app.use(cors())`），本地 3000 → 3001 可直接请求，无需代理。
- 引擎默认端口 3001（`PORT` 可覆盖）；前端默认 3000。
- 引擎的工具是 mock 数据，前端不要试图解析 `result` 的业务语义，按纯文本展示即可。

## 10. 交付前自检

- 没有触碰 `node_modules`（未在受限环境安装）。
- 没有改动 `packages/agent-engine` 源码。
- 已按 `AGENTS.md` 第 5 节更新三处文档：第 4 节台账、`.workbuddy/memory/<日期>.md`、对应 `task-*.md`。