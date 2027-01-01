package auth

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type fakeClock struct {
	now time.Time
}

func (c *fakeClock) Now() time.Time          { return c.now }
func (c *fakeClock) Advance(d time.Duration) { c.now = c.now.Add(d) }

type fileSig struct {
	exists  bool
	size    int64
	modTime time.Time
}

func statSig(t *testing.T, path string) fileSig {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return fileSig{exists: false}
		}
		t.Fatalf("stat %s: %v", path, err)
	}
	return fileSig{exists: true, size: info.Size(), modTime: info.ModTime()}
}

func TestStoreStoresOnlyTokenHash(t *testing.T) {
	dir := t.TempDir()
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	s, err := Open(dir, Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	tok, g, err := s.Issue(IssueRequest{
		ClientType: ClientTypeBrowserExtension,
		ClientID:   "Ext-ABC",
		Label:      "Chrome",
	})
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	if !strings.HasPrefix(g.ID, "g_") || len(g.ID) != 12 {
		t.Fatalf("unexpected grant ID format: %q", g.ID)
	}
	if g.ClientID != "ext-abc" {
		t.Fatalf("expected lowercased client_id, got %q", g.ClientID)
	}
	if g.TokenHash != HashToken(tok) {
		t.Fatalf("token hash mismatch")
	}

	for _, name := range []string{"auth.db", "auth.db-wal"} {
		p := filepath.Join(dir, name)
		data, rErr := os.ReadFile(p)
		if os.IsNotExist(rErr) {
			continue
		}
		if rErr != nil {
			t.Fatalf("ReadFile(%s): %v", p, rErr)
		}
		if bytes.Contains(data, []byte(tok)) {
			t.Fatalf("plaintext token leaked in %s", name)
		}
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	// Re-check after Close checkpointing into auth.db.
	dbBytes, err := os.ReadFile(filepath.Join(dir, "auth.db"))
	if err != nil {
		t.Fatalf("ReadFile(auth.db): %v", err)
	}
	if bytes.Contains(dbBytes, []byte(tok)) {
		t.Fatal("plaintext token leaked in auth.db after close")
	}
}

func TestRevokeAndOnEnd(t *testing.T) {
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	var ended []Grant
	var s *Store
	var err error
	s, err = Open(t.TempDir(), Options{
		Now: clk.Now,
		OnEnd: func(g Grant) {
			// Verify OnEnd is invoked outside s.mu by calling Get.
			if _, ok := s.Get(g.ID); !ok {
				t.Errorf("Get(%s) failed inside OnEnd", g.ID)
			}
			ended = append(ended, g)
		},
	})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = s.Close() }()

	if _, err := s.Revoke("g_missing", EndUser); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Revoke missing err = %v, want ErrNotFound", err)
	}

	tok, g, err := s.Issue(IssueRequest{ClientType: ClientTypeT3PowerTools, ClientID: "t3-1"})
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	revoked, err := s.Revoke(g.ID, EndUser)
	if err != nil {
		t.Fatalf("Revoke: %v", err)
	}
	if revoked.Status != StatusRevoked || revoked.EndReason != EndUser || revoked.EndedAt == nil {
		t.Fatalf("unexpected revoked state: %+v", revoked)
	}
	if len(ended) != 1 || ended[0].ID != g.ID {
		t.Fatalf("OnEnd called %d times, want 1", len(ended))
	}
	// Revoking an already-ended grant must be a no-op and not call OnEnd again.
	revokedAgain, err := s.Revoke(g.ID, EndCLI)
	if err != nil {
		t.Fatalf("second Revoke: %v", err)
	}
	if revokedAgain.EndReason != EndUser {
		t.Fatalf("ended grant reason mutated: %q", revokedAgain.EndReason)
	}
	if len(ended) != 1 {
		t.Fatalf("OnEnd called %d times after second revoke, want 1", len(ended))
	}

	if _, err := s.Authenticate(tok, "app.exe"); !errors.Is(err, ErrTokenRevoked) {
		t.Fatalf("Authenticate revoked err = %v, want ErrTokenRevoked", err)
	}
	if _, err := s.Authenticate("mst_nonexistent", "app.exe"); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("Authenticate unknown err = %v, want ErrInvalidToken", err)
	}
}

func TestIdleExpirationAndNeverPolicy(t *testing.T) {
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	var ended []Grant
	var s *Store
	var err error
	s, err = Open(t.TempDir(), Options{
		Now:   clk.Now,
		OnEnd: func(g Grant) { ended = append(ended, g) },
	})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = s.Close() }()

	tok1, g1, err := s.Issue(IssueRequest{ClientType: ClientTypeBrowserExtension, ClientID: "ext-expire"})
	if err != nil {
		t.Fatalf("Issue g1: %v", err)
	}
	tok2, g2, err := s.Issue(IssueRequest{ClientType: ClientTypeBrowserExtension, ClientID: "ext-never"})
	if err != nil {
		t.Fatalf("Issue g2: %v", err)
	}
	never := "never"
	if _, err := s.Update(g2.ID, nil, &never); err != nil {
		t.Fatalf("Update never: %v", err)
	}
	bad := "idle:7d"
	if _, err := s.Update(g2.ID, nil, &bad); !errors.Is(err, ErrInvalidPolicy) {
		t.Fatalf("Update invalid policy err = %v, want ErrInvalidPolicy", err)
	}

	clk.Advance(91 * 24 * time.Hour)
	if _, err := s.Authenticate(tok1, "browser.exe"); !errors.Is(err, ErrTokenExpired) {
		t.Fatalf("Authenticate expired err = %v, want ErrTokenExpired", err)
	}
	got1, ok := s.Get(g1.ID)
	if !ok || got1.Status != StatusExpired || got1.EndReason != EndIdle || got1.EndedAt == nil {
		t.Fatalf("unexpected expired grant state: %+v", got1)
	}
	if len(ended) != 1 || ended[0].ID != g1.ID {
		t.Fatalf("OnEnd called %d times, want 1 for %s", len(ended), g1.ID)
	}
	// Repeating Authenticate on already expired grant must not fire OnEnd again.
	if _, err := s.Authenticate(tok1, "browser.exe"); !errors.Is(err, ErrTokenExpired) {
		t.Fatalf("second Authenticate expired err = %v, want ErrTokenExpired", err)
	}
	if len(ended) != 1 {
		t.Fatalf("OnEnd fired again on already-expired grant")
	}

	foundExpiredEvent := false
	for _, ev := range s.Events(50) {
		if ev.GrantID == g1.ID && ev.Kind == EventExpired && ev.Detail == EndIdle {
			foundExpiredEvent = true
		}
	}
	if !foundExpiredEvent {
		t.Fatalf("missing expired event for %s", g1.ID)
	}

	clk.Advance(1000 * 24 * time.Hour)
	if _, err := s.Authenticate(tok2, "browser.exe"); err != nil {
		t.Fatalf("never policy grant failed after +1091 days: %v", err)
	}
}

func TestLastUsedThrottle(t *testing.T) {
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	var s *Store
	var err error
	s, err = Open(t.TempDir(), Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = s.Close() }()

	tok, g, err := s.Issue(IssueRequest{ClientType: ClientTypeT3PowerTools, ClientID: "t3-throttle"})
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	before := s.grantWrites.Load()
	for i := 0; i < 1000; i++ {
		if _, err := s.Authenticate(tok, "t3.exe"); err != nil {
			t.Fatalf("Authenticate #%d: %v", i, err)
		}
	}
	if delta := s.grantWrites.Load() - before; delta != 1 {
		t.Fatalf("expected 1 DB write for 1000 Authenticate calls, got %d", delta)
	}

	// Empty exe must not overwrite existing LastUsedExe.
	clk.Advance(15 * time.Minute)
	got, err := s.Authenticate(tok, "")
	if err != nil {
		t.Fatalf("Authenticate +15m: %v", err)
	}
	if got.LastUsedExe != "t3.exe" {
		t.Fatalf("empty exe overwrote LastUsedExe: got %q", got.LastUsedExe)
	}
	if delta := s.grantWrites.Load() - before; delta != 2 {
		t.Fatalf("expected 2 DB writes after +15m, got %d", delta)
	}
	stored, _ := s.Get(g.ID)
	if stored.LastUsedAt == nil || !stored.LastUsedAt.Equal(clk.Now()) {
		t.Fatalf("LastUsedAt not updated: %v vs %v", stored.LastUsedAt, clk.Now())
	}
}

func TestIdleZeroWrite(t *testing.T) {
	dir := t.TempDir()
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	seed, err := Open(dir, Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("seed Open: %v", err)
	}
	if _, _, err := seed.Issue(IssueRequest{ClientType: ClientTypeBrowserExtension, ClientID: "seed"}); err != nil {
		t.Fatalf("seed Issue: %v", err)
	}
	if err := seed.Close(); err != nil {
		t.Fatalf("seed Close: %v", err)
	}
	s, err := Open(dir, Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	dbPath := filepath.Join(dir, "auth.db")
	walPath := filepath.Join(dir, "auth.db-wal")
	dbBefore := statSig(t, dbPath)
	walBefore := statSig(t, walPath)

	clk.Advance(10 * time.Minute)
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	dbAfter := statSig(t, dbPath)
	walAfter := statSig(t, walPath)
	if dbBefore != dbAfter {
		t.Fatalf("auth.db changed on idle Open->Close: before=%+v after=%+v", dbBefore, dbAfter)
	}
	if walBefore != walAfter && !(walBefore.exists && walBefore.size == 0 && !walAfter.exists) {
		t.Fatalf("auth.db-wal changed on idle Open->Close: before=%+v after=%+v", walBefore, walAfter)
	}
	if s.grantWrites.Load() != 0 {
		t.Fatalf("expected 0 grant writes on idle Open->Close, got %d", s.grantWrites.Load())
	}

	// Re-open existing DB and verify zero write as well.
	s2, err := Open(dir, Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	dbBefore2 := statSig(t, dbPath)
	walBefore2 := statSig(t, walPath)
	clk.Advance(10 * time.Minute)
	if err := s2.Close(); err != nil {
		t.Fatalf("reopen Close: %v", err)
	}
	dbAfter2 := statSig(t, dbPath)
	walAfter2 := statSig(t, walPath)
	if dbBefore2 != dbAfter2 {
		t.Fatalf("auth.db changed on idle reopen->Close: before=%+v after=%+v", dbBefore2, dbAfter2)
	}
	if walBefore2 != walAfter2 && !(walBefore2.exists && walBefore2.size == 0 && !walAfter2.exists) {
		t.Fatalf("auth.db-wal changed on idle reopen->Close: before=%+v after=%+v", walBefore2, walAfter2)
	}
	if s2.grantWrites.Load() != 0 {
		t.Fatalf("expected 0 grant writes on idle reopen->Close, got %d", s2.grantWrites.Load())
	}
}

func TestReauthorizeReplacesOldGrant(t *testing.T) {
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	var ended []Grant
	var s *Store
	var err error
	s, err = Open(t.TempDir(), Options{
		Now:   clk.Now,
		OnEnd: func(g Grant) { ended = append(ended, g) },
	})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = s.Close() }()

	tok1, g1, err := s.Issue(IssueRequest{
		ClientType: ClientTypeBrowserExtension,
		ClientID:   "Ext-Same",
		Label:      "v1",
	})
	if err != nil {
		t.Fatalf("first Issue: %v", err)
	}
	disp := "My Browser"
	if _, err := s.Update(g1.ID, &disp, nil); err != nil {
		t.Fatalf("Update display_name: %v", err)
	}

	clk.Advance(2 * time.Hour)
	tok2, g2, err := s.Issue(IssueRequest{
		ClientType: ClientTypeBrowserExtension,
		ClientID:   "ext-same",
		Label:      "v2",
	})
	if err != nil {
		t.Fatalf("second Issue: %v", err)
	}
	if _, err := s.Authenticate(tok1, ""); !errors.Is(err, ErrTokenRevoked) {
		t.Fatalf("old token err = %v, want ErrTokenRevoked", err)
	}
	if _, err := s.Authenticate(tok2, ""); err != nil {
		t.Fatalf("new token Authenticate failed: %v", err)
	}
	oldLoaded, _ := s.Get(g1.ID)
	if oldLoaded.Status != StatusReplaced || oldLoaded.EndReason != EndReplaced {
		t.Fatalf("old grant unexpected status: %+v", oldLoaded)
	}
	if len(ended) != 1 || ended[0].ID != g1.ID {
		t.Fatalf("OnEnd called %d times, want 1 for old grant", len(ended))
	}
	if g2.ReauthorizeCount != 1 {
		t.Fatalf("ReauthorizeCount = %d, want 1", g2.ReauthorizeCount)
	}
	if !g2.FirstAuthorizedAt.Equal(g1.FirstAuthorizedAt) {
		t.Fatalf("FirstAuthorizedAt not inherited: got %v want %v", g2.FirstAuthorizedAt, g1.FirstAuthorizedAt)
	}
	if g2.DisplayName != disp {
		t.Fatalf("DisplayName not inherited: got %q want %q", g2.DisplayName, disp)
	}
	var activeRows int
	if err := s.db.QueryRow(
		`SELECT COUNT(1) FROM client_grants WHERE client_type = ? AND client_id = ? AND status = 'active'`,
		ClientTypeBrowserExtension, "ext-same",
	).Scan(&activeRows); err != nil {
		t.Fatalf("count active rows: %v", err)
	}
	if activeRows != 1 {
		t.Fatalf("activeRows = %d, want 1", activeRows)
	}
	active, ok := s.ActiveFor(ClientTypeBrowserExtension, "EXT-SAME")
	if !ok || active.ID != g2.ID {
		t.Fatalf("ActiveFor case-insensitive mismatch: ok=%v active=%+v", ok, active)
	}
}

func TestEventsCapAndPrune(t *testing.T) {
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	var s *Store
	var err error
	s, err = Open(t.TempDir(), Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = s.Close() }()

	for i := 0; i < 600; i++ {
		if err := s.LogEvent("g_test", EventRejected, fmt.Sprintf("ev-%d", i)); err != nil {
			t.Fatalf("LogEvent #%d: %v", i, err)
		}
	}
	var count int
	if err := s.db.QueryRow(`SELECT COUNT(1) FROM client_grant_events`).Scan(&count); err != nil {
		t.Fatalf("count events: %v", err)
	}
	if count != MaxEvents {
		t.Fatalf("event count = %d, want %d", count, MaxEvents)
	}
	if got := len(s.Events(0)); got != 100 {
		t.Fatalf("Events(0) len = %d, want 100", got)
	}
	if got := len(s.Events(999)); got != MaxEvents {
		t.Fatalf("Events(999) len = %d, want %d", got, MaxEvents)
	}
	newest := s.Events(1)[0]
	if newest.Detail != "ev-599" {
		t.Fatalf("newest event = %q, want ev-599", newest.Detail)
	}

	// Prune: ended 31 days ago deleted, ended 29 days ago retained.
	_, gOld, _ := s.Issue(IssueRequest{ClientType: ClientTypeBrowserExtension, ClientID: "old-ended"})
	if _, err := s.Revoke(gOld.ID, EndUser); err != nil {
		t.Fatalf("Revoke old: %v", err)
	}
	clk.Advance(2 * 24 * time.Hour)
	_, gRecent, _ := s.Issue(IssueRequest{ClientType: ClientTypeBrowserExtension, ClientID: "recent-ended"})
	if _, err := s.Revoke(gRecent.ID, EndUser); err != nil {
		t.Fatalf("Revoke recent: %v", err)
	}
	clk.Advance(29 * 24 * time.Hour)

	pruned, err := s.Prune()
	if err != nil {
		t.Fatalf("Prune: %v", err)
	}
	if pruned != 1 {
		t.Fatalf("Prune deleted = %d, want 1", pruned)
	}
	if _, ok := s.Get(gOld.ID); ok {
		t.Fatal("grant ended 31 days ago should be pruned")
	}
	if _, ok := s.Get(gRecent.ID); !ok {
		t.Fatal("grant ended 29 days ago should be retained")
	}
}

func TestSetIdleDaysAndRevokeWhere(t *testing.T) {
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	var s *Store
	var err error
	s, err = Open(t.TempDir(), Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = s.Close() }()

	if s.IdleDays() != 90 {
		t.Fatalf("default IdleDays = %d, want 90", s.IdleDays())
	}
	_, g1, _ := s.Issue(IssueRequest{ClientType: ClientTypeBrowserExtension, ClientID: "a1"})
	_, g2, _ := s.Issue(IssueRequest{ClientType: ClientTypeT3PowerTools, ClientID: "a2"})
	if err := s.SetIdleDays(7); !errors.Is(err, ErrInvalidPolicy) {
		t.Fatalf("SetIdleDays(7) err = %v, want ErrInvalidPolicy", err)
	}
	if err := s.SetIdleDays(30); err != nil {
		t.Fatalf("SetIdleDays(30): %v", err)
	}
	if s.IdleDays() != 30 {
		t.Fatalf("IdleDays = %d, want 30", s.IdleDays())
	}
	for _, id := range []string{g1.ID, g2.ID} {
		got, _ := s.Get(id)
		if got.ExpiresPolicy != "idle:30d" {
			t.Fatalf("grant %s policy = %q, want idle:30d", id, got.ExpiresPolicy)
		}
	}

	revoked, err := s.RevokeWhere(func(g Grant) bool {
		return g.ClientType == ClientTypeT3PowerTools
	}, EndRevokeAll)
	if err != nil {
		t.Fatalf("RevokeWhere: %v", err)
	}
	if len(revoked) != 1 || revoked[0].ID != g2.ID {
		t.Fatalf("RevokeWhere got %+v, want only %s", revoked, g2.ID)
	}
	if got1, _ := s.Get(g1.ID); got1.Status != StatusActive {
		t.Fatalf("non-matching grant should remain active: %+v", got1)
	}
}
