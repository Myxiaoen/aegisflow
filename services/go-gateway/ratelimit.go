package main

import (
	"sync"
	"time"
)

// RateLimiter 是按用户维度的固定窗口计数器。
// 单实例内存实现；多实例部署需换 Redis（见 task-go-gateway.md 第 9 节）。
type RateLimiter struct {
	mu       sync.Mutex
	limit    int
	window   time.Duration
	counters map[string]*windowCounter
	now      func() time.Time
}

type windowCounter struct {
	start time.Time
	count int
}

func NewRateLimiter(limit int, window time.Duration) *RateLimiter {
	return &RateLimiter{
		limit:    limit,
		window:   window,
		counters: make(map[string]*windowCounter),
		now:      time.Now,
	}
}

// Allow 判断该用户本次请求是否放行。limit <= 0 表示关闭限流。
func (r *RateLimiter) Allow(userID string) bool {
	if r.limit <= 0 {
		return true
	}
	r.mu.Lock()
	defer r.mu.Unlock()

	now := r.now()
	c, ok := r.counters[userID]
	if !ok || now.Sub(c.start) >= r.window {
		r.counters[userID] = &windowCounter{start: now, count: 1}
		return true
	}
	c.count++
	return c.count <= r.limit
}

// RetryAfterSeconds 返回当前窗口剩余秒数（至少 1 秒），用于 429 响应头。
func (r *RateLimiter) RetryAfterSeconds(userID string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	c, ok := r.counters[userID]
	if !ok {
		return 1
	}
	remaining := r.window - r.now().Sub(c.start)
	if remaining < time.Second {
		return 1
	}
	return int(remaining.Seconds()) + 1
}

// Cleanup 移除过期窗口，由 main 的定时器调用，防止 map 无限增长。
func (r *RateLimiter) Cleanup() {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	for id, c := range r.counters {
		if now.Sub(c.start) >= r.window {
			delete(r.counters, id)
		}
	}
}
