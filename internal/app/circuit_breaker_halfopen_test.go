package app

import (
	"testing"
	"time"
)

// TestCircuitBreakerHalfOpenAndConcurrentBackoff 验证 #6、#12。
func TestCircuitBreakerHalfOpenAndConcurrentBackoff(t *testing.T) {
	now := time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	br := newBreakerRegistry()
	br.now = func() time.Time { return now }

	// 同一冷却周期里的 4 个并发 500 只计一次退避，保持 5s。
	for i := 0; i < 4; i++ {
		br.recordTransient("r1", "http_500", 0)
	}
	h := br.snapshot("r1", true)
	if h.State != "cooldown" || h.Until == nil || h.Until.Sub(now) != 5*time.Second {
		t.Fatalf("4 concurrent failures in same cooldown must stay at 5s, got %+v", h)
	}

	// 冷却到期且尚无探测请求时状态为 half_open，不带 until。
	now = now.Add(5 * time.Second)
	h = br.snapshot("r1", true)
	if h.State != "half_open" || h.Until != nil {
		t.Fatalf("elapsed cooldown must report half_open without until, got %+v", h)
	}

	// 半开探测拿到租约；在租约期内拒绝第二个探测；租约超时后允许再次探测避免卡死。
	ok1, probe1 := br.allow("r1")
	ok2, _ := br.allow("r1")
	if !ok1 || !probe1 || ok2 {
		t.Fatalf("half-open must admit one probe within lease, got (%v,%v) and %v", ok1, probe1, ok2)
	}
	now = now.Add(2 * time.Minute)
	ok3, probe3 := br.allow("r1")
	if !ok3 || !probe3 {
		t.Fatalf("expired half-open probe lease must admit a new probe, got (%v,%v)", ok3, probe3)
	}
}
