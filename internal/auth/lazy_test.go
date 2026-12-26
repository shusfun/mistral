package auth

import (
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestOpenMissingDBCreatesNothing(t *testing.T) {
	dir := t.TempDir()
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	s, err := Open(dir, Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if got := s.List("all"); len(got) != 0 {
		t.Fatalf("List(all) len = %d, want 0", len(got))
	}
	if _, err := s.Authenticate("mst_x", ""); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("Authenticate(mst_x) err = %v, want ErrInvalidToken", err)
	}
	if got := s.IdleDays(); got != 90 {
		t.Fatalf("IdleDays() = %d, want 90", got)
	}
	if got := s.Events(10); len(got) != 0 {
		t.Fatalf("Events(10) len = %d, want 0", len(got))
	}
	n, err := s.Prune()
	if err != nil {
		t.Fatalf("Prune: %v", err)
	}
	if n != 0 {
		t.Fatalf("Prune() = %d, want 0", n)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("expected empty dir after idle Open/Close, got %v", names)
	}
}

func TestFirstIssueCreatesDB(t *testing.T) {
	dir := t.TempDir()
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	s, err := Open(dir, Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	tok, _, err := s.Issue(IssueRequest{
		ClientType: ClientTypeBrowserExtension,
		ClientID:   "ext-lazy",
		Label:      "Lazy",
	})
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "auth.db")); err != nil {
		t.Fatalf("expected auth.db after Issue: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	s2, err := Open(dir, Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer func() { _ = s2.Close() }()
	if _, err := s2.Authenticate(tok, "chrome.exe"); err != nil {
		t.Fatalf("Authenticate after reopen failed: %v", err)
	}
}

func TestImportLegacyEmptyCreatesNothing(t *testing.T) {
	dir := t.TempDir()
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	s, err := Open(dir, Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	n, err := s.ImportLegacy(nil)
	if err != nil {
		t.Fatalf("ImportLegacy(nil): %v", err)
	}
	if n != 0 {
		t.Fatalf("ImportLegacy(nil) = %d, want 0", n)
	}
	n, err = s.ImportLegacy([]LegacyGrant{
		{ID: "e1", ClientType: ClientTypeBrowserExtension, ClientID: "c1", Token: ""},
		{ID: "e2", ClientType: ClientTypeT3PowerTools, ClientID: "c2", Token: ""},
	})
	if err != nil {
		t.Fatalf("ImportLegacy(empty tokens): %v", err)
	}
	if n != 0 {
		t.Fatalf("ImportLegacy(empty tokens) = %d, want 0", n)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("expected empty dir after empty ImportLegacy, got %v", names)
	}
}

func TestSetIdleDaysCreatesDB(t *testing.T) {
	dir := t.TempDir()
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	s, err := Open(dir, Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := s.SetIdleDays(30); err != nil {
		t.Fatalf("SetIdleDays(30): %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "auth.db")); err != nil {
		t.Fatalf("expected auth.db after SetIdleDays: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	s2, err := Open(dir, Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer func() { _ = s2.Close() }()
	if got := s2.IdleDays(); got != 30 {
		t.Fatalf("IdleDays() after reopen = %d, want 30", got)
	}
}

func TestClosedStoreDoesNotCreateDB(t *testing.T) {
	dir := t.TempDir()
	clk := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	s, err := Open(dir, Options{Now: clk.Now})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, _, err := s.Issue(IssueRequest{ClientType: ClientTypeT3PowerTools, ClientID: "after-close"}); !errors.Is(err, sql.ErrConnDone) {
		t.Fatalf("Issue after Close err = %v, want sql.ErrConnDone", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected empty dir after Issue on closed store, got %d entries", len(entries))
	}
}
