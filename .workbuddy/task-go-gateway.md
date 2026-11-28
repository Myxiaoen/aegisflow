# Go 网关 MVP 执行规格（可交接）

> 读者：接手实现的开发者或其他 agent。不需要本会话上下文。
> 先读 `AGENTS.md` 第 2、3、4 节（目标 / 红线 / 现状台账），本文件描述本阶段「怎么做」与验收证据。

## 1. 目标与范围

补上四层架构里唯一空白的核心层，解掉台账 4.5 的安全债：`uiContext` 目前由客户端请求体直接提供并注入 system prompt，网关 RBAC 落地前引擎不得暴露到不可信网络。

**目标闭环**：客户端 → 网关（鉴权 + 身份注入 + 限流）→ 引擎 SSE 流 → 原样流式回传客户端。

范围内（本阶段做）：
1. SSE 透明转发：`POST /api/chat`、`POST /api/resume` 反向代理到引擎，流式不缓冲。
2. 服务端 RBAC 注入：从**可信身份来源**解析 `userId` / `userRole`，**覆盖**客户端请求体里的同名字段，客户端无法伪造。
3. Token 限流：按用户维度的固定窗口计数（内存实现，不引 Redis）。
4. 网关自身 `/healthz`。
5. Go 单元测试 + httptest 集成测试（不依赖真实引擎）。

范围外（本阶段不做）：Redis 语义缓存、多租户隔离、部署镜像、真实 SSO/OIDC 对接、TLS 终结。

## 2. 身份来源设计（关键决策）

**不信任客户端 header 直接当身份**——那只是把伪造点从 body 挪到 header，没解决安全问题。本阶段用 HMAC 签名的轻量 token：

- 格式：`v1.<base64url(payload)>.<base64url(hmac-sha256)>`，payload 为 `{"sub","role","exp"}`。
- 密钥来自环境变量 `AEGIS_GATEWAY_SECRET`；未配置时进入 **dev 模式**，用固定开发环境身份并明确告警，方便本地 curl 验证。
- 客户端通过 `Authorization: Bearer <token>` 传入；网关验签 + 校验 `exp` 后才解析身份。
- 验签失败 / 过期 → 401 JSON 错误，不转发引擎。
- `uiContext` 中的 `userId` / `userRole` 由 token 覆盖；`activePage` / `selectedResourceId` 保留客户端值（UI 现场信息，非身份）。
- 生产接真实 SSO 时，只需替换 token 解析函数，转发与注入逻辑不动。

## 3. 限流设计

- 按 `userId` 维度的固定窗口计数（每分钟 N 次），内存 `map[string]*counter` + `sync.Mutex`，定时清理过期窗口。
- 上限由 `AEGIS_RATE_LIMIT_PER_MIN` 配置，默认 60；0 或负数表示关闭。
- 超限 → 429 JSON（`{"error":"rate limit exceeded"}`）+ `Retry-After` 头，不转发引擎。
- 技术债明示：内存实现只适合单实例；多实例部署需换 Redis（范围外）。

## 4. SSE 转发契约

- 上游地址 `AEGIS_ENGINE_URL`，默认 `http://127.0.0.1:3001`。
- 转发时复制请求体，仅替换 `uiContext.userId` / `uiContext.userRole`，其余字段（`threadId` / `message` / `approved` / `activePage` / `selectedResourceId`）原样透传。
- 上游响应：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`，网关必须**逐块 flush**，不得缓冲攒包。
- 上游非 2xx：透传状态码与 JSON 错误体。
- 上游连接失败：502 JSON。
- 客户端断开：`r.Context()` 取消传到上游请求。

## 5. 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8080` | 网关监听端口 |
| `AEGIS_ENGINE_URL` | `http://127.0.0.1:3001` | 引擎地址 |
| `AEGIS_GATEWAY_SECRET` | 空 | token HMAC 密钥；空 = dev 模式 |
| `AEGIS_RATE_LIMIT_PER_MIN` | `60` | 每用户每分钟上限；≤0 关闭 |
| `AEGIS_DEV_USER_ID` | `dev-user` | dev 模式身份 |
| `AEGIS_DEV_USER_ROLE` | `viewer` | dev 模式角色 |

## 6. 文件清单

```
services/go-gateway/
├── go.mod                     # module github.com/aegisflow/go-gateway，go 1.24.8，零外部依赖
├── main.go                    # 配置装载 + 路由 + 启动
├── auth.go                    # token 签发/验签/身份注入到 uiContext
├── auth_test.go               # 签名、篡改、过期、dev 模式、覆盖优先级
├── ratelimit.go               # 固定窗口计数器
├── ratelimit_test.go          # 窗口内/超限/按用户隔离/清理
├── proxy.go                   # SSE 透明转发 + 身份注入 + 错误处理
└── proxy_test.go              # httptest：转发/注入/401/429/502/非2xx透传
```

## 7. 验收清单（实现后逐条勾选并附证据）

- [x] `go test ./...` 24/24 全绿（auth 10 / proxy 8 / ratelimit 6）
- [x] `go vet ./...` 无告警，`gofmt` 已跑
- [x] 真实链路：假引擎 :3001 + 真网关 :8080，curl `POST /api/chat` 完整收到 thought/text/done 三个 SSE 事件
- [x] 伪造防护：客户端 body 塞 `userId=attacker/userRole=admin`，引擎实际收到 `real-user-007/viewer`（`activePage=orders` 保留）
- [x] 401：无 token / 篡改 token 均被拒且不转发（过期在单测覆盖）
- [x] 429：配额 2 次/分钟，第 3 次返回 429 + `Retry-After: 60`
- [x] 非 2xx 透传：httptest 假引擎 400 错误体原样回传（单测覆盖）
- [x] 502：引擎不可达时返回可行动文案，不暴露上游地址（细节写服务端日志）
- [x] SSE 逐块 flush：Python 实测事件到达间隔 0.300s（等于假引擎延迟），确认未被缓冲
- [x] 前端兼容：确认 `web-genui` 的 `engineClient` 改 baseUrl 指向网关即可工作，协议无需改动

> 证据详见 `.workbuddy/memory/2026-11-28.md`。

## 8. 环境注意

- 本机 Go 1.24.8，`GOPROXY=https://goproxy.baidu-int.com,direct`。
- **实现比规格更轻**：最终用标准库 `net/http` + `http.ServeMux` 路由，未引 Gin；`go.mod` 零外部依赖（无 go.sum）。规格初稿写 Gin 是选型草稿，以本节为准。
- 不引 Redis / JWT 第三方库：token 用标准库 `crypto/hmac` + `encoding/base64`，限流用 `sync.Mutex` + map，保持低依赖。
- 构建产物 `services/go-gateway/go-gateway` 已加入 `.gitignore`，构建时用 `go build -o /tmp/...` 或 `go build ./...`（后者会在包目录留下二进制，务必清理）。
- dev 模式必须在启动时向 stderr 打印明确告警；生产必须设置 `AEGIS_GATEWAY_SECRET`。
- 测试一律用 `httptest` 起假引擎，不依赖真实 OpenAI key 或真实引擎进程。

## 9. 后续待办

- 接真实 SSO/OIDC：替换 `parseIdentity` 的 token 来源，注入逻辑不动。
- 多实例部署：限流换 Redis，token 密钥走密钥管理。
- 语义缓存、审计日志、RBAC 细粒度（按资源权限）留到后续阶段。
- 部署层（`deploy/`）待网关稳定后启动。
