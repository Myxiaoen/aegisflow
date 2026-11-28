package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"
)

type config struct {
	port        string
	engineURL   string
	secret      string
	rateLimit   int
	devUserID   string
	devUserRole string
}

func loadConfig() config {
	return config{
		port:        envOr("PORT", "8080"),
		engineURL:   envOr("AEGIS_ENGINE_URL", "http://127.0.0.1:3001"),
		secret:      os.Getenv("AEGIS_GATEWAY_SECRET"),
		rateLimit:   envIntOr("AEGIS_RATE_LIMIT_PER_MIN", 60),
		devUserID:   envOr("AEGIS_DEV_USER_ID", "dev-user"),
		devUserRole: envOr("AEGIS_DEV_USER_ROLE", "viewer"),
	}
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envIntOr(key string, fallback int) int {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		log.Printf("警告：%s=%q 不是整数，使用默认值 %d", key, v, fallback)
		return fallback
	}
	return n
}

func main() {
	cfg := loadConfig()
	auth := NewAuth(cfg.secret)
	if auth.DevMode() {
		log.Printf("警告：AEGIS_GATEWAY_SECRET 未设置，运行在 DEV 模式（无鉴权，身份固定为 %s/%s）。生产环境必须设置密钥！",
			cfg.devUserID, cfg.devUserRole)
	}
	limiter := NewRateLimiter(cfg.rateLimit, time.Minute)

	// 定期清理过期的限流窗口，防止 map 无限增长
	go func() {
		ticker := time.NewTicker(5 * time.Minute)
		defer ticker.Stop()
		for range ticker.C {
			limiter.Cleanup()
		}
	}()

	proxy := newProxyHandler(cfg.engineURL, auth, limiter)
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", healthHandler)
	mux.HandleFunc("/api/chat", proxy.handle)
	mux.HandleFunc("/api/resume", proxy.handle)

	addr := ":" + cfg.port
	log.Printf("AegisFlow 网关已启动 %s → %s（限流 %d 次/分钟/用户）", addr, cfg.engineURL, cfg.rateLimit)
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Fatalf("网关启动失败：%v", err)
	}
	fmt.Fprintln(os.Stderr, "网关已退出")
}
