package main

import (
	"testing"
	"time"
)

func TestAllowWithinLimit(t *testing.T) {
	r := NewRateLimiter(3, time.Minute)
	now := time.Unix(1000, 0)
	r.now = func() time.Time { return now }
	for i := 1; i <= 3; i++ {
		if !r.Allow("u-1") {
			t.Fatalf("第 %d 次请求应放行", i)
		}
	}
	if r.Allow("u-1") {
		t.Fatal("第 4 次请求应被限流")
	}
}

func TestPerUserIsolation(t *testing.T) {
	r := NewRateLimiter(1, time.Minute)
	now := time.Unix(1000, 0)
	r.now = func() time.Time { return now }
	if !r.Allow("u-1") || r.Allow("u-1") {
		t.Fatal("u-1 配额异常")
	}
	if !r.Allow("u-2") {
		t.Fatal("不同用户应独立计数")
	}
}

func TestWindowReset(t *testing.T) {
	r := NewRateLimiter(1, time.Minute)
	now := time.Unix(1000, 0)
	r.now = func() time.Time { return now }
	if !r.Allow("u-1") || r.Allow("u-1") {
		t.Fatal("窗口内应限流")
	}
	now = now.Add(time.Minute)
	if !r.Allow("u-1") {
		t.Fatal("新窗口应重置计数")
	}
}

func TestDisabledLimit(t *testing.T) {
	r := NewRateLimiter(0, time.Minute)
	for i := 0; i < 100; i++ {
		if !r.Allow("u-1") {
			t.Fatalf("limit=0 应关闭限流，第 %d 次被拒", i)
		}
	}
}

func TestRetryAfterSeconds(t *testing.T) {
	r := NewRateLimiter(1, time.Minute)
	now := time.Unix(1000, 0)
	r.now = func() time.Time { return now }
	r.Allow("u-1")
	got := r.RetryAfterSeconds("u-1")
	if got < 59 || got > 61 {
		t.Fatalf("Retry-After 应在 60 秒左右，得到 %d", got)
	}
	now = now.Add(59 * time.Second)
	got = r.RetryAfterSeconds("u-1")
	if got < 1 || got > 2 {
		t.Fatalf("临近窗口结束应返回至少 1 秒，得到 %d", got)
	}
}

func TestCleanup(t *testing.T) {
	r := NewRateLimiter(5, time.Minute)
	now := time.Unix(1000, 0)
	r.now = func() time.Time { return now }
	r.Allow("u-1")
	r.Allow("u-2")
	if len(r.counters) != 2 {
		t.Fatalf("期望 2 个计数器，得到 %d", len(r.counters))
	}
	now = now.Add(2 * time.Minute)
	r.Cleanup()
	if len(r.counters) != 0 {
		t.Fatalf("过期窗口应被清理，剩余 %d", len(r.counters))
	}
}
