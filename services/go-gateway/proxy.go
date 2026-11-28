package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"
)

// uiContext 与 engine 的 UIRuntimeContext 对齐（protocol.ts）。
// 注意：userId/userRole 只由网关写入，忽略客户端传来的同名字段。
type uiContext struct {
	UserID             string `json:"userId,omitempty"`
	UserRole           string `json:"userRole,omitempty"`
	ActivePage         string `json:"activePage,omitempty"`
	SelectedResourceID string `json:"selectedResourceId,omitempty"`
}

type proxyHandler struct {
	engineURL string
	auth      *Auth
	limiter   *RateLimiter
	client    *http.Client
}

func newProxyHandler(engineURL string, auth *Auth, limiter *RateLimiter) *proxyHandler {
	return &proxyHandler{
		engineURL: strings.TrimRight(engineURL, "/"),
		auth:      auth,
		limiter:   limiter,
		// 不设整体超时：SSE 流可能持续数分钟，超时应由引擎侧的 AbortSignal 负责
		client: &http.Client{Transport: http.DefaultTransport},
	}
}

func (p *proxyHandler) handle(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "仅支持 POST")
		return
	}

	identity, err := p.auth.IdentityFromHeader(r.Header.Get("Authorization"))
	if err != nil {
		writeJSONError(w, AuthErrorStatus(err), AuthErrorMessage(err))
		return
	}

	if !p.limiter.Allow(identity.UserID) {
		w.Header().Set("Retry-After", fmt.Sprint(p.limiter.RetryAfterSeconds(identity.UserID)))
		writeJSONError(w, http.StatusTooManyRequests, "请求过于频繁，请稍后重试")
		return
	}

	// 读请求体（限制 256kb，与引擎 express.json limit 对齐）
	body, err := io.ReadAll(io.LimitReader(r.Body, 256*1024+1))
	if err != nil || len(body) > 256*1024 {
		writeJSONError(w, http.StatusBadRequest, "请求体过大或读取失败（上限 256kb）")
		return
	}

	injected, err := injectIdentity(body, identity)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "请求体必须是合法 JSON 对象："+err.Error())
		return
	}

	upstreamURL := p.engineURL + r.URL.Path
	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, upstreamURL, bytes.NewReader(injected))
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "构造上游请求失败")
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")

	resp, err := p.client.Do(req)
	if err != nil {
		// 隐藏上游地址等内部拓扑；细节写服务端日志，客户端只拿到可行动的文案
		log.Printf("上游请求失败 path=%s: %v", r.URL.Path, err)
		writeJSONError(w, http.StatusBadGateway, "引擎服务暂时不可达，请稍后重试或联系运维。")
		return
	}
	defer resp.Body.Close()

	// 非 2xx：透传状态码与错误体（引擎的 400 JSON 错误信息前端要原样展示）
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		for _, key := range []string{"Content-Type"} {
			if v := resp.Header.Get(key); v != "" {
				w.Header().Set(key, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
		return
	}

	// SSE 响应头逐项复制，禁止缓冲
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	flushStream(w, resp.Body)
}

// injectIdentity 把可信身份写入 uiContext，覆盖客户端伪造的同名字段。
// 未知字段原样保留（如 message / threadId / approved）。
func injectIdentity(body []byte, id Identity) ([]byte, error) {
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, err
	}
	if payload == nil {
		payload = make(map[string]json.RawMessage)
	}

	var ctx uiContext
	if raw, ok := payload["uiContext"]; ok {
		// 客户端提交的 UI 现场字段保留，身份字段稍后覆盖
		_ = json.Unmarshal(raw, &ctx)
	}
	ctx.UserID = id.UserID
	ctx.UserRole = id.Role

	ctxRaw, err := json.Marshal(ctx)
	if err != nil {
		return nil, err
	}
	payload["uiContext"] = ctxRaw
	return json.Marshal(payload)
}

// flushStream 逐块读取并立即 flush，避免 SSE 被攒成一次性输出。
func flushStream(w http.ResponseWriter, src io.Reader) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		_, _ = io.Copy(w, src)
		return
	}
	buf := make([]byte, 4096)
	for {
		n, err := src.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return // 客户端断开
			}
			flusher.Flush()
		}
		if err != nil {
			return
		}
	}
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}

// healthHandler 网关自身健康检查。
func healthHandler(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "service": "aegisflow-gateway", "ts": time.Now().Unix()})
}
