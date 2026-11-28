package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func newTestAuth() *Auth {
	a := NewAuth("test-secret")
	a.now = func() time.Time { return time.Unix(1_700_000_000, 0) }
	return a
}

func bearerToken(t *testing.T, a *Auth, id Identity) string {
	t.Helper()
	token, err := a.IssueToken(id, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	return "Bearer " + token
}

func TestProxyForwardsSSEWithIdentityInjection(t *testing.T) {
	var gotBody map[string]json.RawMessage
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &gotBody)
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "event: thought\ndata: {\"message\":\"ok\"}\n\n")
	}))
	defer engine.Close()

	auth := newTestAuth()
	p := newProxyHandler(engine.URL, auth, NewRateLimiter(60, time.Minute))
	req := httptest.NewRequest("POST", "/api/chat", strings.NewReader(
		`{"threadId":"t-1","message":"hi","uiContext":{"userId":"forged","userRole":"admin","activePage":"orders"}}`))
	req.Header.Set("Authorization", bearerToken(t, auth, Identity{UserID: "real-user", Role: "viewer"}))
	rec := httptest.NewRecorder()
	p.handle(rec, req)

	if rec.Code != 200 {
		t.Fatalf("期望 200，得到 %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "event: thought") {
		t.Fatalf("SSE 未透传: %s", rec.Body.String())
	}
	if rec.Header().Get("X-Accel-Buffering") != "no" {
		t.Fatal("X-Accel-Buffering 头未透传")
	}

	var ctx struct {
		UserID     string `json:"userId"`
		UserRole   string `json:"userRole"`
		ActivePage string `json:"activePage"`
	}
	_ = json.Unmarshal(gotBody["uiContext"], &ctx)
	if ctx.UserID != "real-user" || ctx.UserRole != "viewer" {
		t.Fatalf("身份未被服务端覆盖: %+v", ctx)
	}
	if ctx.ActivePage != "orders" {
		t.Fatalf("UI 现场字段应保留: %+v", ctx)
	}
	if string(gotBody["threadId"]) != `"t-1"` || string(gotBody["message"]) != `"hi"` {
		t.Fatalf("业务字段被破坏: %v", gotBody)
	}
}

func TestProxyResumeWithoutClientUIContext(t *testing.T) {
	var gotBody map[string]json.RawMessage
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &gotBody)
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "event: done\ndata: {\"status\":\"completed\"}\n\n")
	}))
	defer engine.Close()

	auth := newTestAuth()
	p := newProxyHandler(engine.URL, auth, NewRateLimiter(60, time.Minute))
	// 前端 streamResume 不传 uiContext，网关必须自行构造
	req := httptest.NewRequest("POST", "/api/resume", strings.NewReader(`{"threadId":"t-1","approved":true}`))
	req.Header.Set("Authorization", bearerToken(t, auth, Identity{UserID: "u-9", Role: "admin"}))
	rec := httptest.NewRecorder()
	p.handle(rec, req)

	if rec.Code != 200 {
		t.Fatalf("期望 200，得到 %d", rec.Code)
	}
	var ctx map[string]string
	_ = json.Unmarshal(gotBody["uiContext"], &ctx)
	if ctx["userId"] != "u-9" || ctx["userRole"] != "admin" {
		t.Fatalf("resume 路径未注入身份: %+v", ctx)
	}
	if string(gotBody["approved"]) != "true" {
		t.Fatalf("approved 被破坏: %s", gotBody["approved"])
	}
}

func TestProxyRejectsMissingToken(t *testing.T) {
	called := false
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		called = true
	}))
	defer engine.Close()

	p := newProxyHandler(engine.URL, newTestAuth(), NewRateLimiter(60, time.Minute))
	req := httptest.NewRequest("POST", "/api/chat", strings.NewReader(`{"threadId":"t","message":"hi"}`))
	rec := httptest.NewRecorder()
	p.handle(rec, req)

	if rec.Code != 401 {
		t.Fatalf("期望 401，得到 %d", rec.Code)
	}
	if called {
		t.Fatal("401 不应转发到引擎")
	}
	if !strings.Contains(rec.Body.String(), "Authorization") {
		t.Fatalf("错误信息应给出修复指引: %s", rec.Body.String())
	}
}

func TestProxyRejectsTamperedToken(t *testing.T) {
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("篡改 token 不应转发到引擎")
	}))
	defer engine.Close()

	p := newProxyHandler(engine.URL, newTestAuth(), NewRateLimiter(60, time.Minute))
	req := httptest.NewRequest("POST", "/api/chat", strings.NewReader(`{"threadId":"t","message":"hi"}`))
	req.Header.Set("Authorization", "Bearer v1.eyJzdWIiOiJ1In0.bad-signature")
	rec := httptest.NewRecorder()
	p.handle(rec, req)
	if rec.Code != 401 {
		t.Fatalf("期望 401，得到 %d", rec.Code)
	}
}

func TestProxyRateLimit(t *testing.T) {
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "event: done\ndata: {}\n\n")
	}))
	defer engine.Close()

	auth := newTestAuth()
	limiter := NewRateLimiter(1, time.Minute)
	now := time.Unix(1_700_000_000, 0)
	limiter.now = func() time.Time { return now }
	p := newProxyHandler(engine.URL, auth, limiter)
	token := bearerToken(t, auth, Identity{UserID: "u-1", Role: "viewer"})

	first := httptest.NewRecorder()
	req1 := httptest.NewRequest("POST", "/api/chat", strings.NewReader(`{"threadId":"t","message":"hi"}`))
	req1.Header.Set("Authorization", token)
	p.handle(first, req1)
	if first.Code != 200 {
		t.Fatalf("首次应放行，得到 %d", first.Code)
	}

	second := httptest.NewRecorder()
	req2 := httptest.NewRequest("POST", "/api/chat", strings.NewReader(`{"threadId":"t","message":"hi"}`))
	req2.Header.Set("Authorization", token)
	p.handle(second, req2)
	if second.Code != 429 {
		t.Fatalf("第二次应限流，得到 %d", second.Code)
	}
	if second.Header().Get("Retry-After") == "" {
		t.Fatal("429 应带 Retry-After")
	}
}

func TestProxyPassesThroughUpstreamError(t *testing.T) {
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(400)
		_, _ = io.WriteString(w, `{"error":"threadId 不合法"}`)
	}))
	defer engine.Close()

	auth := newTestAuth()
	p := newProxyHandler(engine.URL, auth, NewRateLimiter(60, time.Minute))
	req := httptest.NewRequest("POST", "/api/chat", strings.NewReader(`{"threadId":"bad","message":"hi"}`))
	req.Header.Set("Authorization", bearerToken(t, auth, Identity{UserID: "u-1", Role: "viewer"}))
	rec := httptest.NewRecorder()
	p.handle(rec, req)
	if rec.Code != 400 {
		t.Fatalf("期望透传 400，得到 %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "threadId 不合法") {
		t.Fatalf("错误体未透传: %s", rec.Body.String())
	}
}

func TestProxyEngineUnreachable(t *testing.T) {
	auth := newTestAuth()
	p := newProxyHandler("http://127.0.0.1:1", auth, NewRateLimiter(60, time.Minute))
	req := httptest.NewRequest("POST", "/api/chat", strings.NewReader(`{"threadId":"t","message":"hi"}`))
	req.Header.Set("Authorization", bearerToken(t, auth, Identity{UserID: "u-1", Role: "viewer"}))
	rec := httptest.NewRecorder()
	p.handle(rec, req)
	if rec.Code != 502 {
		t.Fatalf("期望 502，得到 %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "不可达") {
		t.Fatalf("错误信息不明确: %s", rec.Body.String())
	}
}

func TestProxyRejectsMethodAndLargeBody(t *testing.T) {
	p := newProxyHandler("http://127.0.0.1:1", newTestAuth(), NewRateLimiter(60, time.Minute))

	get := httptest.NewRecorder()
	p.handle(get, httptest.NewRequest("GET", "/api/chat", nil))
	if get.Code != 405 {
		t.Fatalf("GET 应被拒，得到 %d", get.Code)
	}

	big := strings.Repeat("x", 300*1024)
	req := httptest.NewRequest("POST", "/api/chat", strings.NewReader(big))
	rec := httptest.NewRecorder()
	p.handle(rec, req)
	if rec.Code != 401 {
		t.Fatalf("无 token 的大 body 应先被鉴权拦截，得到 %d", rec.Code)
	}
}
