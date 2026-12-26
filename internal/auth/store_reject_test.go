package auth

import (
	"errors"
	"testing"
	"time"
)

// 被 accept 拒绝的鉴权不得刷新 last_used，否则「Token 对、Origin 错」的请求能让授权永不闲置过期。
func TestRejectedAuthenticateDoesNotTouchLastUsed(t *testing.T) {
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	s, err := Open(t.TempDir(), Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = s.Close() }()

	tok, g, err := s.Issue(IssueRequest{ClientType: ClientTypeBrowserExtension, ClientID: "ext-origin"})
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	before := s.grantWrites.Load()
	reject := errors.New("origin mismatch")
	for i := 0; i < 3; i++ {
		clk.Advance(20 * time.Minute)
		if _, err := s.Authenticate(tok, "evil.exe", func(Grant) error { return reject }); !errors.Is(err, reject) {
			t.Fatalf("Authenticate #%d: want reject, got %v", i, err)
		}
	}
	if delta := s.grantWrites.Load() - before; delta != 0 {
		t.Fatalf("rejected Authenticate wrote %d times, want 0", delta)
	}
	stored, _ := s.Get(g.ID)
	if stored.LastUsedAt != nil {
		t.Fatalf("rejected Authenticate set LastUsedAt=%v", stored.LastUsedAt)
	}
	if stored.LastUsedExe == "evil.exe" {
		t.Fatalf("rejected Authenticate recorded exe %q", stored.LastUsedExe)
	}

	got, err := s.Authenticate(tok, "msedge.exe", func(Grant) error { return nil })
	if err != nil {
		t.Fatalf("accepted Authenticate: %v", err)
	}
	if got.LastUsedAt == nil || got.LastUsedExe != "msedge.exe" {
		t.Fatalf("accepted Authenticate did not touch: %+v", got)
	}
}
