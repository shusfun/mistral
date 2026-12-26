package auth

import (
	"bytes"
	"errors"
	"regexp"
	"strings"
	"testing"
	"time"
)

type errReader struct{ err error }

func (e errReader) Read([]byte) (int, error) { return 0, e.err }

func TestNewTokenFormatAndUniqueness(t *testing.T) {
	re := regexp.MustCompile(`^mst_[0-9A-Za-z]{43}$`)
	seen := make(map[string]struct{}, 1000)
	for i := 0; i < 1000; i++ {
		tok, err := NewToken(nil)
		if err != nil {
			t.Fatalf("NewToken #%d failed: %v", i, err)
		}
		if !re.MatchString(tok) {
			t.Fatalf("token %q does not match %s", tok, re.String())
		}
		if _, dup := seen[tok]; dup {
			t.Fatalf("duplicate token generated at #%d: %s", i, tok)
		}
		seen[tok] = struct{}{}
	}
}

func TestNewTokenLeftPadAllZerosAndMax(t *testing.T) {
	zeros := make([]byte, 32)
	tok, err := NewToken(bytes.NewReader(zeros))
	if err != nil {
		t.Fatalf("NewToken(zeros) failed: %v", err)
	}
	want := "mst_" + strings.Repeat("0", 43)
	if tok != want {
		t.Fatalf("got %q, want %q", tok, want)
	}

	maxBytes := bytes.Repeat([]byte{0xff}, 32)
	maxTok, err := NewToken(bytes.NewReader(maxBytes))
	if err != nil {
		t.Fatalf("NewToken(max) failed: %v", err)
	}
	if len(maxTok) != 4+43 {
		t.Fatalf("len(maxTok) = %d, want %d (%q)", len(maxTok), 4+43, maxTok)
	}
}

func TestNewTokenAndIssuePropagateRandomError(t *testing.T) {
	sentinel := errors.New("entropy_exhausted")
	if _, err := NewToken(errReader{err: sentinel}); !errors.Is(err, sentinel) {
		t.Fatalf("NewToken error = %v, want %v", err, sentinel)
	}

	s, err := Open(t.TempDir(), Options{Random: errReader{err: sentinel}})
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	defer func() { _ = s.Close() }()

	if _, _, err := s.Issue(IssueRequest{
		ClientType: ClientTypeBrowserExtension,
		ClientID:   "ext-1",
	}); !errors.Is(err, sentinel) {
		t.Fatalf("Issue error = %v, want %v", err, sentinel)
	}
	if got := s.List("all"); len(got) != 0 {
		t.Fatalf("expected empty store after failed Issue, got %d grants", len(got))
	}
}

func TestTokenHint(t *testing.T) {
	tok := "mst_000000000000000000000000000000000000000abcd"
	if got := TokenHint(tok); got != "mst_…abcd" {
		t.Fatalf("TokenHint(new) = %q, want mst_…abcd", got)
	}
	legacy := strings.Repeat("a", 60) + "9f0c"
	if got := TokenHint(legacy); got != "mst_…9f0c" {
		t.Fatalf("TokenHint(legacy) = %q, want mst_…9f0c", got)
	}
	if got := TokenHint("xy"); got != "mst_…xy" {
		t.Fatalf("TokenHint(short) = %q, want mst_…xy", got)
	}
}

func TestRequiredScopeTable(t *testing.T) {
	cases := []struct {
		method string
		path   string
		scope  string
		ok     bool
	}{
		{"GET", "/healthz", ScopeStatus, true},
		{"GET", "/api/v1/status", ScopeStatus, true},
		{"GET", "/api/v1/capabilities", ScopeStatus, true},
		{"POST", "/api/v1/capabilities", ScopeStatus, true},
		{"POST", "/api/v1/extension/heartbeat", ScopeStatus, true},
		{"POST", "/api/v1/manager/show", ScopeStatus, true},
		{"POST", "/api/v1/translate", ScopeTranslate, true},
		{"POST", "/api/v1/translate/lookup", ScopeTranslate, true},
		{"POST", "/api/v1/translate/stream", ScopeTranslate, true},
		{"POST", "/api/v1/translate/priority", ScopeTranslate, true},
		{"GET", "/api/v1/events", ScopeEvents, true},
		{"GET", "/api/v1/revisions", ScopeRevise, true},
		{"POST", "/api/v1/revisions", ScopeRevise, true},
		{"GET", "/api/v1/revisions/history", ScopeRevise, true},
		{"POST", "/api/v1/client/logout", ScopeSelf, true},
		// negative cases
		{"DELETE", "/api/v1/revisions", "", false},
		{"POST", "/api/v1/events", "", false},
		{"GET", "/api/v1/settings", "", false},
		{"get", "/healthz", "", false},
		{"GET", "/api/v1/status/", "", false},
	}
	for _, tc := range cases {
		scope, ok := RequiredScope(tc.method, tc.path)
		if scope != tc.scope || ok != tc.ok {
			t.Errorf("RequiredScope(%q, %q) = (%q, %v), want (%q, %v)", tc.method, tc.path, scope, ok, tc.scope, tc.ok)
		}
	}

	extGrant := Grant{Scopes: ScopesFor(ClientTypeBrowserExtension)}
	if !HasScope(extGrant, ScopeRevise) {
		t.Fatal("browser_extension must have revise scope")
	}
	t3Grant := Grant{Scopes: ScopesFor(ClientTypeT3PowerTools)}
	if HasScope(t3Grant, ScopeRevise) {
		t.Fatal("t3_powertools must NOT have revise scope")
	}
	if !HasScope(t3Grant, ScopeStatus) || !HasScope(t3Grant, ScopeTranslate) || !HasScope(t3Grant, ScopeEvents) || !HasScope(t3Grant, ScopeSelf) {
		t.Fatalf("t3_powertools missing expected scopes: %v", t3Grant.Scopes)
	}
	if HasScope(t3Grant, "") {
		t.Fatal("empty scope must not match")
	}
	// Mutating returned slice must not affect future calls.
	s1 := ScopesFor(ClientTypeBrowserExtension)
	s1[0] = "tampered"
	if s2 := ScopesFor(ClientTypeBrowserExtension); s2[0] != ScopeStatus {
		t.Fatalf("ScopesFor returned shared slice: %v", s2)
	}
}

func TestPolicyAndExpiresAt(t *testing.T) {
	for days, want := range map[int]string{0: "never", 30: "idle:30d", 90: "idle:90d", 180: "idle:180d"} {
		got, err := PolicyForDays(days)
		if err != nil || got != want {
			t.Fatalf("PolicyForDays(%d) = (%q, %v), want (%q, nil)", days, got, err, want)
		}
	}
	for _, bad := range []int{-1, 1, 7, 60, 365} {
		if _, err := PolicyForDays(bad); !errors.Is(err, ErrInvalidPolicy) {
			t.Fatalf("PolicyForDays(%d) err = %v, want ErrInvalidPolicy", bad, err)
		}
	}

	base := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	if exp := ExpiresAt(Grant{FirstAuthorizedAt: base, ExpiresPolicy: "never"}); exp != nil {
		t.Fatalf("never policy should return nil ExpiresAt, got %v", exp)
	}
	migrated := base.Add(10 * 24 * time.Hour)
	reauth := base.Add(20 * 24 * time.Hour)
	used := base.Add(30 * 24 * time.Hour)
	g := Grant{
		FirstAuthorizedAt:  base,
		MigratedAt:         &migrated,
		LastReauthorizedAt: &reauth,
		LastUsedAt:         &used,
		ExpiresPolicy:      "idle:90d",
	}
	exp := ExpiresAt(g)
	want := used.Add(90 * 24 * time.Hour)
	if exp == nil || !exp.Equal(want) {
		t.Fatalf("ExpiresAt = %v, want %v", exp, want)
	}
}
