# AegisFlow 引擎加固（消息序列不变量 + 断点自愈）

## 任务要求

### 用户原始 QUERY
> 这个目录是我用来学习这个AI应用开发工程师的一个demo，你先看一下这个项目吧

> 动手做吧

### 明确调整
- 承接上一轮的审查结论与建议顺序：先修 P0-1/P0-2（同属消息序列不变量），再修 P0-3，再补 P1，最后才做前端。来源：本会话上一轮我的建议，用户以"动手做吧"确认。

### 需求清单
- r1（must, content_quality）：模型一次返回多个 tool_calls 时全部处理，不得只执行第一个后留下未回应的 `tool_call_id`；含高危工具的批次走一次人工审批，批准/拒绝都保证每个 id 都有对应 tool 消息。
- r2（must, content_quality）：历史压缩的切割点不得切断 `assistant(tool_calls)` 与其 `tool` 回复的配对，压缩后消息序列仍合法。
- r3（must, content_quality）：checkpoint 写盘原子化；文件损坏时能隔离坏文件并从空状态自愈，不使该 threadId 永久不可用。
- r4（must, content_quality）：把验证手段落成仓库内的回归测试，覆盖上述三个缺陷的复现场景。
- r5（ideal, content_quality）：补齐 P1 可靠性——所有终止路径都发 `done`、模型调用带超时、客户端断开可中止推理。
- r6（ideal, content_quality）：`protocol.ts` 事件载荷类型化为可辨识联合，消除 `data: any` 与两个接口载荷形状不一致。
- r7（must, delivery）：项目目标与当前完成部分须固定到项目文档并持续维护——`AGENTS.md` 第 4 节为现状权威快照，阶段结束即更新；工作日志与长期记忆同步。来源：用户本轮「你要一直记得并且对文档进行更新」。
- r8（must, delivery）：提供可交接的执行规格文档，使其他 agent/人无需本会话上下文即可完成 `web-genui` MVP，且不踩环境坑（不得在受限环境装 Next）。来源：用户「要做的东西是不是都记录好了，我可以用别的agent完成么」。
- r9（must, content_quality）：`web-genui` 最小闭环——消费整批 `calls[]` / `results[]` 载荷，渲染六类事件，整批审批卡，`error`/`done` 收尾可见，`threadId` 持久化。
- r10（ideal, content_quality）：前端核心逻辑（SSE 解析、事件归约）不依赖 next/react 即可单测，保证受限环境也能验证。

## 环境理解
- 已确认：`tsc --noEmit` 通过；依赖完整；`pnpm-lock.yaml` 中无 `modelcontextprotocol`（MCP 层未落地）。
- 已确认：沙箱为 Linux，项目 `node_modules` 内的 esbuild 是 darwin-arm64 二进制，`tsx` 在沙箱不可用；`tsc` 编译成 JS 后用 `node` 可正常运行。验证一律走 tsc + node。
- 已确认：`apps/web-genui`、`packages/mcp-servers`、`services/go-gateway`、`deploy` 为空目录；git 零提交。
- 已确认：`/tmp/aegis-verify/` 存有上一轮的 mock OpenAI 端点（会按官方规则校验消息序列）、压缩边界脚本、requests.log。

## 规划及进度

### 当前计划
- [x] 复现三个 P0 并取得证据（已完成，见证据节）
- [x] r1/r2：新增 `src/messages.ts` 归一与 `pickCompactionCutoff`，loop 改为整批处理 + 整批审批
- [x] r3：store 原子写 + `.corrupt-<ts>` 隔离自愈 + 旧字段迁移 + `AEGIS_CHECKPOINT_DIR` 覆盖
- [x] r5/r6：done 全覆盖、超时、AbortSignal、SSE 心跳、协议载荷可辨识联合
- [x] r4：`test/` 26 个用例入库，`npm test` 一键跑（沙箱 25 通过 + 1 跳过）
- [x] 更新 `AGENTS.md` 红线，补充"消息序列不变量"
- [x] r7：`AGENTS.md` 第 4 节进度台账 + 第 5 节文档维护约定、工作日志、长期记忆三处同步
- [ ] 下一步：`apps/web-genui` 最小 SSE 消费闭环（消费整批载荷、四类事件渲染、整批审批卡）
- [x] r8：`.workbuddy/task-web-genui-mvp.md` 可交接规格（含环境禁令：禁止在受限环境装 Next）
- [x] r9：`apps/web-genui` 源码完成；`next build` / `tsc --noEmit` / 生产服务 SSR 已在 `/tmp` 镜像验证通过；仅剩浏览器点击手测
- [x] r10：前端零依赖单测 20 例通过（SSE 解析 8 + 状态归约 7 + 客户端 5）

### 未解决项与下一步
- [x] 沙箱 `tsx` 不可用 → 测试链路改为 `tsc` + `node --test`，本机与沙箱一致。
- [x] 沙箱禁止同进程 loopback（纯 `node:http` 也 ECONNRESET）→ 测试改为进程内 harness + HTTP 用例探测后跳过；express/SSE 层用跨进程 curl 实测通过。
- [ ] `apps/web-genui` / `packages/mcp-servers` / `services/go-gateway` / `deploy` 仍为空目录，是下一步的独立阶段（不在本次范围）。
- [ ] 仓库零提交、无 README：本次未处理，属于工程卫生阶段。

## 关键证据及证据分析

### P0-1 并行 tool_calls（已实测）
- 落盘 checkpoint 为 `user → assistant[call_A,call_B] → tool#call_A`，第二轮请求即 400 `Missing: call_B`，之后同一 threadId 每次请求都返回同一 400。
- 证据文件：`/tmp/aegis-verify/requests.log`（三次请求的消息序列）、`/tmp/aegis-verify/run/.checkpoints/t-parallel.json`。

### P0-2 压缩边界（已实测）
- 12 条消息触发压缩后剩 4 条，`buildLayeredMessages` 序列为 `["system","tool#a4","assistant[a5]","tool#a5","assistant"]`，首个非 system 消息是孤儿 tool 消息。

### P0-3 checkpoint 损坏（已实测）
- 截断的 JSON 文件导致该 threadId 连续两次都报 `Unexpected end of JSON input`；同名新 thread 正常（3 个事件）。

### 静态确认（未实测）
- 熔断路径只发 `error` 不发 `done`（`loop.ts:118`）；OpenAI 客户端无 `timeout`（`loop.ts:8-11`）；无 `req.on('close')` 中止；`uiContext` 直取请求体进 system prompt。

### 修复后的验证结果（2026-11-27）
- 单元 16 例 + 引擎行为 9 例全部通过，HTTP 层 1 例因沙箱 loopback 限制跳过：`# tests 26 / pass 25 / fail 0 / skipped 1`。
- 跨进程实测（真实 express + 严格校验 mock + curl）：并行两调用 → `tool_call(calls=2)`、`tool_result(results=2)`、`done(completed)`；落盘序列为 `user → assistant[call_A,call_B] → tool#call_A → tool#call_B → assistant`，`pending=null`；mock 端两次请求序列均合法。
- `resume` 无待审批 → `error(no_pending_approval)` + `done(no_pending_approval)`，无模型调用；非法 `threadId` → HTTP 400 前置拦截；`GET /healthz` → `{"ok":true}`。
- 过程中修正的是测试替身而非产品代码：oracle 里 `if (open)` 对空数组误判为非法；fake client 未识别压缩摘要请求导致脚本错位。

### 项目文档维护（2026-11-27，本轮新增 r7）
- `AGENTS.md` 第 4 节「当前实现状态（进度台账）」：分层完成度表（引擎 ✅，其余四层空目录）、引擎 9 项已具备能力、协议载荷要点、验证基线（26 例 / 25 通过 + 1 跳过）、已知限制与技术债。
- `AGENTS.md` 第 5 节「文档维护约定」：把「阶段结束必须同时更新第 4 节 + 工作日志 + task 文档」写成硬规则，并要求协议变更同步 `protocol.ts` 与 4.3 节。
- 长期记忆已写入项目目标、四层架构、当前完成度与文档维护约定，后续会话可直接续接。
- 下一步前端要点：`tool_call` / `tool_result` / `approval_required` 均为整批载荷，审批卡需一次展示整批调用；开工前先确认能否安装 next/react 依赖。

### web-genui 落地（2026-11-27）
- 可交接规格：`.workbuddy/task-web-genui-mvp.md`；`AGENTS.md` 4.1 表格的前端行指向它，作为唯一交接入口。
- 纯逻辑：`lib/protocol.ts`（与引擎契约对齐）、`lib/sse.ts`（增量解析）、`lib/reducer.ts`（事件→状态）、`lib/engineClient.ts`（可注入 fetch 的流式客户端）。
- UI：`app/{layout,page}.tsx`、`app/globals.css`、`components/{ChatPanel,EventCard,ApprovalCard}.tsx`。
- 验证：`node --test` 15 例全过；`ts.transpileModule` 对 11 个文件语法校验通过（只查语法，类型需 react/next 类型）。
- 镜像验证（2026-11-27）：`apps/web-genui` 复制到 `/tmp/genui-build`，`npm install` 29 包后 `next build` 成功（首屏 4.17 kB / First Load JS 91.5 kB）、`tsc --noEmit` exit 0、`next start` 的 `GET /` 200 且 SSR HTML 命中标题/空态提示/发送按钮。宿主 `node_modules` 未被触碰。
- 镜像验证的意外收获：`next build` 报 `Can't resolve './sse.js'`，webpack 不认 `.js`→`.ts`，补 `resolve.extensionAlias` 后通过；该坑已写入规格第 5 节。
- 未验证：真实浏览器点击交互（本环境无 GUI）。

## 工具使用与问题反馈
- `tsx` 在本沙箱报 esbuild 平台不匹配（darwin-arm64 vs linux-arm64）；替代路径：`tsc` 编译到 `/tmp/aegis-verify/out` + `/tmp/aegis-verify/node_modules` 软链 + `/tmp/aegis-verify/package.json` 声明 `type: module`，已验证可用。
- 删除操作受范围校验约束：`rm -rf` 与 `rmdir` 被拒，仅"清单内普通文件"删除可执行；因此清理中间产物优先放 `/tmp`，避免在仓库内产生需要删除的目录。
- 项目目录 `packages/agent-engine/dist` 曾由编译产生，已按清单删除 6 个文件；空目录因 `rmdir` 受限未能移除（`.gitignore` 已覆盖 dist/）。

## 中间产物与文档
- `/tmp/aegis-verify/mock-openai.mjs`：按官方规则校验消息序列的 mock 端点（可复用为集成测试蓝本）。
- `/tmp/aegis-verify/compact-test.mjs`：压缩边界复现脚本。
- `/tmp/aegis-verify/out/`：编译产物；`/tmp/aegis-verify/run/`：隔离的 checkpoint 目录。
- 仓库新增：`src/messages.ts`、`src/app.ts`、`test/{unit,integration,http-smoke}.test.ts`、`test/support/{fakeModelClient,fakeResponse,sequenceOracle,httpClient,mockUpstream,sse}.ts`、`tsconfig.test.json`。
- 仓库改写：`src/{protocol,store,context,loop,server}.ts`、`package.json`（scripts）、`.gitignore`（加 `dist-test/`）、`AGENTS.md`（红线第 4、5 条）。
- `.workbuddy/memory/2026-11-27.md`：本轮工作日志。
- 前端新增：`apps/web-genui/{package.json,next.config.mjs,tsconfig.json,tsconfig.test.json}`、`app/{layout.tsx,page.tsx,globals.css}`、`lib/{protocol,sse,reducer,engineClient}.ts`、`components/{ChatPanel,EventCard,ApprovalCard}.tsx`、`test/{sse,reducer}.test.ts`。
- 交接文档：`.workbuddy/task-web-genui-mvp.md`。
- 镜像验证产物：`/tmp/genui-build`（含 `node_modules`、`.next`、`build2.log`）、`/tmp/aegis-verify/genui-test`（前端单测编译产物）、`/tmp/aegis-verify/genui2.log`。