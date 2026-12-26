package app

import (
	"bufio"
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/auth"
)

func seedAllowedExtensionState(t *testing.T, dir string, allowed []string) {
	t.Helper()
	st := persistedState{
		Config: Config{
			Backend:           "auto",
			AllowedExtensions: allowed,
			RouteOrder:        []string{"local"},
		},
	}
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "state.json"), b, 0600); err != nil {
		t.Fatal(err)
	}
}

func assertAuthDBMigratedCount(t *testing.T, dir string, want int) {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(dir, "auth.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var total, migrated int
	if err := db.QueryRow(`SELECT COUNT(1), COALESCE(SUM(CASE WHEN migrated = 1 THEN 1 ELSE 0 END), 0) FROM client_grants`).Scan(&total, &migrated); err != nil {
		t.Fatal(err)
	}
	if total != want || migrated != want {
		t.Fatalf("auth.db counts total=%d migrated=%d, want %d/%d", total, migrated, want, want)
	}
}

func newLoopbackServer(t *testing.T, a *App) *httptest.Server {
	t.Helper()
	srv := httptest.NewUnstartedServer(a.Handler())
	srv.Config.ConnContext = a.connContext
	srv.Start()
	t.Cleanup(srv.Close)
	return srv
}

func TestClientAuthMigrateSchema1(t *testing.T) {
	dir := t.TempDir()
	seedAllowedExtensionState(t, dir, []string{"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"})
	fixture, err := os.ReadFile(filepath.Join("testdata", "client_auth", "secrets_schema1.json"))
	if err != nil {
		t.Fatal(err)
	}
	secretsPath := filepath.Join(dir, secretsFileName)
	if err := os.WriteFile(secretsPath, fixture, 0600); err != nil {
		t.Fatal(err)
	}

	plainByAcct := map[string]string{
		"token":           "schema1-admin-token-0123456789abcdef",
		"ext:leg_s1_ext1": "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
		"ext:leg_s1_ext2": "legacy-s1-ext-token-222222",
		"ext:leg_s1_ext3": "legacy-s1-ext-token-333333",
		"ext:leg_s1_t3_1": "legacy-s1-t3-token-111111",
		"ext:leg_s1_t3_2": "legacy-s1-t3-token-222222",
		"ext:leg_s1_t3_3": "legacy-s1-t3-token-333333",
	}
	var mu sync.Mutex
	deleted := map[string]int{}
	restore := setCredentialHooksForTest(credentialBackend{
		readKeychain: func(_, acct string) (string, error) {
			if v, ok := plainByAcct[acct]; ok {
				return v, nil
			}
			return "", errCredentialNotFound
		},
		writeKeychain: func(_, acct, val string) error {
			mu.Lock()
			plainByAcct[acct] = val
			mu.Unlock()
			return nil
		},
		deleteKeychain: func(_, acct string) error {
			mu.Lock()
			deleted[acct]++
			mu.Unlock()
			return nil
		},
		protectDPAPI:   func(p string) (string, error) { return "dpapi:stub:" + p, nil },
		unprotectDPAPI: func(s string) (string, error) { return strings.TrimPrefix(s, "dpapi:stub:"), nil },
	})
	defer restore()

	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	h := a.Handler()
	checks := []struct {
		token  string
		origin string
	}{
		{plainByAcct["ext:leg_s1_ext1"], "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm"},
		{plainByAcct["ext:leg_s1_ext2"], "chrome-extension://edhbbapfabbclogflaljpghhfmkopohn"},
		{plainByAcct["ext:leg_s1_ext3"], "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
		{plainByAcct["ext:leg_s1_t3_1"], ""},
		{plainByAcct["ext:leg_s1_t3_2"], ""},
		{plainByAcct["ext:leg_s1_t3_3"], ""},
	}
	for i, c := range checks {
		hdr := map[string]string{"Authorization": "Bearer " + c.token}
		if c.origin != "" {
			hdr["Origin"] = c.origin
		}
		w := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/status", "", hdr)
		if w.Code != 200 {
			a.Close()
			t.Fatalf("migrated token #%d auth failed: %d %s", i, w.Code, w.Body.String())
		}
	}
	a.Close()

	afterBytes, err := os.ReadFile(secretsPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(afterBytes), `"client_tokens"`) {
		t.Fatalf("secrets.json must not contain client_tokens after migration: %s", afterBytes)
	}
	assertAuthDBMigratedCount(t, dir, 6)
	for _, acct := range []string{"ext:leg_s1_ext1", "ext:leg_s1_ext2", "ext:leg_s1_ext3", "ext:leg_s1_t3_1", "ext:leg_s1_t3_2", "ext:leg_s1_t3_3"} {
		if deleted[acct] == 0 {
			t.Errorf("expected keychain entry %q to be deleted after migration", acct)
		}
	}

	// Second boot must perform idempotent 0-import and leave secrets.json bytes unchanged.
	b, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("second New failed: %v", err)
	}
	b.Close()
	afterSecondBytes, err := os.ReadFile(secretsPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(afterBytes, afterSecondBytes) {
		t.Fatalf("secrets.json changed on second boot:\nbefore=%s\nafter=%s", afterBytes, afterSecondBytes)
	}
	assertAuthDBMigratedCount(t, dir, 6)
}

func TestClientAuthMigrateSchema2(t *testing.T) {
	dir := t.TempDir()
	seedAllowedExtensionState(t, dir, []string{"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"})
	fixture, err := os.ReadFile(filepath.Join("testdata", "client_auth", "secrets_schema2.json"))
	if err != nil {
		t.Fatal(err)
	}
	secretsPath := filepath.Join(dir, secretsFileName)
	if err := os.WriteFile(secretsPath, fixture, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	h := a.Handler()
	checks := []struct {
		token  string
		origin string
	}{
		{"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm"},
		{"legacy-s2-ext-token-222222", "chrome-extension://edhbbapfabbclogflaljpghhfmkopohn"},
		{"legacy-s2-ext-token-333333", "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},
		{"legacy-s2-t3-token-111111", ""},
		{"legacy-s2-t3-token-222222", ""},
		{"legacy-s2-t3-token-333333", ""},
	}
	for i, c := range checks {
		hdr := map[string]string{"Authorization": "Bearer " + c.token}
		if c.origin != "" {
			hdr["Origin"] = c.origin
		}
		w := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/status", "", hdr)
		if w.Code != 200 {
			a.Close()
			t.Fatalf("migrated schema2 token #%d auth failed: %d %s", i, w.Code, w.Body.String())
		}
	}
	a.Close()

	afterBytes, err := os.ReadFile(secretsPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(afterBytes), `"client_tokens"`) {
		t.Fatalf("secrets.json must not contain client_tokens after migration: %s", afterBytes)
	}
	assertAuthDBMigratedCount(t, dir, 6)

	b, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("second NewPlugin failed: %v", err)
	}
	n, err := b.authStore.ImportLegacy([]auth.LegacyGrant{{
		ID:         "leg_s2_ext1",
		ClientType: auth.ClientTypeBrowserExtension,
		ClientID:   "epficbaecbjclndbkkkdoliihpnbdejm",
		Token:      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
	}})
	if err != nil || n != 0 {
		b.Close()
		t.Fatalf("repeat ImportLegacy n=%d err=%v, want 0/nil", n, err)
	}
	b.Close()
	afterSecondBytes, err := os.ReadFile(secretsPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(afterBytes, afterSecondBytes) {
		t.Fatalf("secrets.json changed on second boot")
	}
	assertAuthDBMigratedCount(t, dir, 6)
}

func TestClientAuthRevokedExpiredInvalidCodes(t *testing.T) {
	now := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	curNow := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	orig := authStoreOptionsForTest
	authStoreOptionsForTest = func(opts *auth.Options) { opts.Now = curNow }
	defer func() { authStoreOptionsForTest = orig }()

	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	tokRev, gRev, err := a.authStore.Issue(auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "t3-rev-client-01"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.authStore.Revoke(gRev.ID, auth.EndUser); err != nil {
		t.Fatal(err)
	}
	wRev := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/status", "", map[string]string{"Authorization": "Bearer " + tokRev})
	if wRev.Code != 401 || !strings.Contains(wRev.Body.String(), `"token_revoked"`) {
		t.Fatalf("revoked want 401 token_revoked, got %d %s", wRev.Code, wRev.Body.String())
	}

	tokExp, _, err := a.authStore.Issue(auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "t3-exp-client-01"})
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	now = now.Add(91 * 24 * time.Hour)
	mu.Unlock()
	wExp := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/status", "", map[string]string{"Authorization": "Bearer " + tokExp})
	if wExp.Code != 401 || !strings.Contains(wExp.Body.String(), `"token_expired"`) {
		t.Fatalf("expired want 401 token_expired, got %d %s", wExp.Code, wExp.Body.String())
	}

	wInv := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/status", "", map[string]string{"Authorization": "Bearer totally-random-token"})
	if wInv.Code != 401 || !strings.Contains(wInv.Body.String(), `"invalid_token"`) {
		t.Fatalf("invalid want 401 invalid_token, got %d %s", wInv.Code, wInv.Body.String())
	}
}

func TestClientAuthScopesEnforcement(t *testing.T) {
	a := fixtureApp(t)
	defer a.Close()
	h := a.Handler()

	t3Tok, _, err := a.authStore.Issue(auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "t3-scope-client"})
	if err != nil {
		t.Fatal(err)
	}
	extID := "epficbaecbjclndbkkkdoliihpnbdejm"
	extTok, _, err := a.authStore.Issue(auth.IssueRequest{ClientType: auth.ClientTypeBrowserExtension, ClientID: extID})
	if err != nil {
		t.Fatal(err)
	}

	wRev := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/revisions", `{}`, map[string]string{
		"Authorization": "Bearer " + t3Tok,
		"Content-Type":  "application/json",
	})
	if wRev.Code != 403 || !strings.Contains(wRev.Body.String(), `"insufficient_scope"`) {
		t.Fatalf("t3 POST /api/v1/revisions want 403 insufficient_scope, got %d %s", wRev.Code, wRev.Body.String())
	}

	wSet := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/settings", "", map[string]string{
		"Authorization": "Bearer " + t3Tok,
	})
	if wSet.Code != 403 {
		t.Fatalf("t3 GET /api/v1/settings want 403, got %d %s", wSet.Code, wSet.Body.String())
	}

	wExt := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/revisions", `{}`, map[string]string{
		"Authorization": "Bearer " + extTok,
		"Origin":        "chrome-extension://" + extID,
		"Content-Type":  "application/json",
	})
	if wExt.Code == 401 || wExt.Code == 403 {
		t.Fatalf("extension POST /api/v1/revisions must pass auth/scope, got %d %s", wExt.Code, wExt.Body.String())
	}
}

func TestClientAuthOriginRules(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	extID := "epficbaecbjclndbkkkdoliihpnbdejm"
	extTok, _, err := a.authStore.Issue(auth.IssueRequest{ClientType: auth.ClientTypeBrowserExtension, ClientID: extID})
	if err != nil {
		t.Fatal(err)
	}
	t3Tok, _, err := a.authStore.Issue(auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "t3-origin-client"})
	if err != nil {
		t.Fatal(err)
	}

	// Extension token without Origin -> 401.
	w1 := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/status", "", map[string]string{"Authorization": "Bearer " + extTok})
	if w1.Code != 401 {
		t.Fatalf("extension without Origin want 401, got %d %s", w1.Code, w1.Body.String())
	}

	// Extension token with mismatched whitelisted Origin -> 401.
	w2 := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/status", "", map[string]string{
		"Authorization": "Bearer " + extTok,
		"Origin":        "chrome-extension://edhbbapfabbclogflaljpghhfmkopohn",
	})
	if w2.Code != 401 {
		t.Fatalf("extension with mismatched Origin want 401, got %d %s", w2.Code, w2.Body.String())
	}

	// Direct auth() check with non-whitelisted Origin -> 401 invalid_token.
	rNonWL := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/status", nil)
	rNonWL.Header.Set("Authorization", "Bearer "+extTok)
	rNonWL.Header.Set("Origin", "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")
	wNonWL := httptest.NewRecorder()
	a.auth(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })(wNonWL, rNonWL)
	if wNonWL.Code != 401 {
		t.Fatalf("auth() with non-whitelisted Origin want 401, got %d %s", wNonWL.Code, wNonWL.Body.String())
	}

	// Middleware rejects non-whitelisted Origin with 403 origin_rejected.
	wNonWLMw := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/status", "", map[string]string{
		"Authorization": "Bearer " + extTok,
		"Origin":        "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
	})
	if wNonWLMw.Code != 403 {
		t.Fatalf("middleware with non-whitelisted Origin want 403, got %d %s", wNonWLMw.Code, wNonWLMw.Body.String())
	}

	// T3 token with Origin -> 401.
	w3 := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/status", "", map[string]string{
		"Authorization": "Bearer " + t3Tok,
		"Origin":        "http://127.0.0.1:19820",
	})
	if w3.Code != 401 {
		t.Fatalf("t3 with Origin want 401, got %d %s", w3.Code, w3.Body.String())
	}
}

func TestClientAuthSSERevokeDisconnectsOnlyTarget(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	tok1, g1, err := a.authStore.Issue(auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "t3-sse-client-01"})
	if err != nil {
		t.Fatal(err)
	}
	tok2, _, err := a.authStore.Issue(auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "t3-sse-client-02"})
	if err != nil {
		t.Fatal(err)
	}

	openSSE := func(tok string) (*http.Response, chan error) {
		req, _ := http.NewRequest("GET", srv.URL+"/api/v1/events", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("connect SSE failed: %v", err)
		}
		if resp.StatusCode != 200 {
			t.Fatalf("SSE status = %d", resp.StatusCode)
		}
		done := make(chan error, 1)
		go func() {
			r := bufio.NewReader(resp.Body)
			for {
				_, err := r.ReadString('\n')
				if err != nil {
					done <- err
					return
				}
			}
		}()
		return resp, done
	}

	resp1, done1 := openSSE(tok1)
	defer resp1.Body.Close()
	resp2, done2 := openSSE(tok2)
	defer resp2.Body.Close()

	if _, err := a.authStore.Revoke(g1.ID, auth.EndUser); err != nil {
		t.Fatal(err)
	}

	select {
	case err := <-done1:
		if !errors.Is(err, io.EOF) {
			t.Fatalf("revoked SSE expected EOF, got %v", err)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("revoked SSE did not close within 1s")
	}

	select {
	case err := <-done2:
		t.Fatalf("unrelated SSE closed unexpectedly: %v", err)
	case <-time.After(1500 * time.Millisecond):
	}
}

func TestClientAuthPairRateLimitSameExeAndGlobal(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	srv := newLoopbackServer(t, a)

	postPair := func(clientID string) *http.Response {
		resp, err := srv.Client().Post(srv.URL+"/api/v1/extension/pair/request", "application/json",
			strings.NewReader(`{"client_type":"t3_powertools","client_id":"`+clientID+`","version":"1.0.0"}`))
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	r1 := postPair("t3-exe-limit-01")
	_ = r1.Body.Close()
	if r1.StatusCode != 200 {
		t.Fatalf("first pair request want 200, got %d", r1.StatusCode)
	}
	r2 := postPair("t3-exe-limit-02")
	_ = r2.Body.Close()
	if r2.StatusCode != 429 {
		t.Fatalf("second pending from same exe want 429, got %d", r2.StatusCode)
	}
	if ra, err := strconv.Atoi(r2.Header.Get("Retry-After")); err != nil || ra < 1 {
		t.Fatalf("expected Retry-After >= 1, got %q", r2.Header.Get("Retry-After"))
	}

	// Global cap 8 (via non-ConnContext requests where exe is unknown).
	a2, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a2.Close()
	h2 := a2.Handler()
	for i := 0; i < 8; i++ {
		cid := "t3-global-cap-0" + strconv.Itoa(i)
		w := doReq(h2, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
			`{"client_type":"t3_powertools","client_id":"`+cid+`","version":"1.0.0"}`,
			map[string]string{"Content-Type": "application/json"})
		if w.Code != 200 {
			t.Fatalf("global request #%d want 200, got %d %s", i, w.Code, w.Body.String())
		}
	}
	w9 := doReq(h2, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"t3_powertools","client_id":"t3-global-cap-09","version":"1.0.0"}`,
		map[string]string{"Content-Type": "application/json"})
	if w9.Code != 429 {
		t.Fatalf("9th global pending want 429, got %d %s", w9.Code, w9.Body.String())
	}
	if ra, err := strconv.Atoi(w9.Header().Get("Retry-After")); err != nil || ra < 1 {
		t.Fatalf("expected Retry-After >= 1 on global cap 429, got %q", w9.Header().Get("Retry-After"))
	}
}

func TestClientAuthPairPollIncludesVersions(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	reqW := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"t3_powertools","client_id":"t3-poll-ver-001","version":"1.0.0"}`,
		map[string]string{"Content-Type": "application/json"})
	var tk struct {
		RequestID string `json:"request_id"`
	}
	_ = json.Unmarshal(reqW.Body.Bytes(), &tk)
	appW := doAdminJSON(t, a, "POST", "/api/v1/extension/pair/approve", map[string]any{"request_id": tk.RequestID})
	if appW.Code != 200 {
		t.Fatalf("approve failed: %d %s", appW.Code, appW.Body.String())
	}
	pollW := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/extension/pair/poll?request_id="+tk.RequestID, "", nil)
	var out map[string]any
	if err := json.Unmarshal(pollW.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out["manager_version"] != Version {
		t.Fatalf("manager_version = %v, want %v", out["manager_version"], Version)
	}
	if out["min_client_api_version"] != float64(minClientAPIVersion) {
		t.Fatalf("min_client_api_version = %v, want %d", out["min_client_api_version"], minClientAPIVersion)
	}
	for _, k := range []string{"token", "extension_version", "api_version"} {
		if _, ok := out[k]; !ok {
			t.Fatalf("poll approved response missing %q: %+v", k, out)
		}
	}
}

func TestClientAuthStatusPendingRequesterVisibility(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	srv := newLoopbackServer(t, a)

	reqResp, err := srv.Client().Post(srv.URL+"/api/v1/extension/pair/request", "application/json",
		strings.NewReader(`{"client_type":"t3_powertools","client_id":"t3-req-vis-001","version":"1.0.0"}`))
	if err != nil {
		t.Fatal(err)
	}
	reqBody, _ := io.ReadAll(reqResp.Body)
	_ = reqResp.Body.Close()
	if reqResp.StatusCode != 200 {
		t.Fatalf("pair request failed: %d %s", reqResp.StatusCode, reqBody)
	}
	if strings.Contains(string(reqBody), "requester") {
		t.Fatalf("pair/request response must not include requester: %s", reqBody)
	}

	adminW := doAdminJSON(t, a, "GET", "/api/v1/status", nil)
	var adminOut struct {
		Extension struct {
			Pending []struct {
				Requester struct {
					Exe string `json:"exe"`
				} `json:"requester"`
			} `json:"pending_pairings"`
		} `json:"extension"`
	}
	if err := json.Unmarshal(adminW.Body.Bytes(), &adminOut); err != nil {
		t.Fatal(err)
	}
	if len(adminOut.Extension.Pending) != 1 {
		t.Fatalf("expected 1 pending ticket, got %d", len(adminOut.Extension.Pending))
	}
	selfExe, _ := os.Executable()
	if selfExe != "" && adminOut.Extension.Pending[0].Requester.Exe != "" {
		if !strings.EqualFold(adminOut.Extension.Pending[0].Requester.Exe, selfExe) {
			t.Fatalf("requester.exe = %q, want %q", adminOut.Extension.Pending[0].Requester.Exe, selfExe)
		}
	} else if !strings.Contains(adminW.Body.String(), `"requester"`) {
		t.Fatalf("admin status pending missing requester field: %s", adminW.Body.String())
	}

	tok, _, err := a.authStore.Issue(auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "t3-nonadmin-01"})
	if err != nil {
		t.Fatal(err)
	}
	cliW := doReq(a.Handler(), "GET", "http://127.0.0.1:19820/api/v1/status", "", map[string]string{"Authorization": "Bearer " + tok})
	if cliW.Code != 200 {
		t.Fatalf("client status failed: %d %s", cliW.Code, cliW.Body.String())
	}
	if strings.Contains(cliW.Body.String(), `"pending_pairings"`) || strings.Contains(cliW.Body.String(), `"requester"`) {
		t.Fatalf("client status leaked pending/requester: %s", cliW.Body.String())
	}
}

func TestClientAuthStatusGrantExactKeys(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if _, _, err := a.authStore.Issue(auth.IssueRequest{
		ClientType:    auth.ClientTypeT3PowerTools,
		ClientID:      "t3-keys-client",
		Label:         "T3 Keys",
		ClientVersion: "1.2.3",
	}); err != nil {
		t.Fatal(err)
	}

	w := doAdminJSON(t, a, "GET", "/api/v1/status", nil)
	var out struct {
		Extension struct {
			Grants []map[string]any `json:"grants"`
		} `json:"extension"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Extension.Grants) != 1 {
		t.Fatalf("expected 1 grant, got %d", len(out.Extension.Grants))
	}
	keys := make([]string, 0, len(out.Extension.Grants[0]))
	for k := range out.Extension.Grants[0] {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	want := []string{"client_type", "client_version", "display_name", "id", "last_used_at", "online", "status"}
	if !reflect.DeepEqual(keys, want) {
		t.Fatalf("extension.grants[0] keys = %v, want %v", keys, want)
	}
}

func TestClientAuthSingleAuthenticatePerRequest(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	tok, _, err := a.authStore.Issue(auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "t3-once-client"})
	if err != nil {
		t.Fatal(err)
	}

	before := clientAuthenticateCallsForTest.Load()
	w := doReq(a.Handler(), "GET", "http://127.0.0.1:19820/api/v1/status", "", map[string]string{
		"Authorization": "Bearer " + tok,
	})
	if w.Code != 200 {
		t.Fatalf("status failed: %d %s", w.Code, w.Body.String())
	}
	after := clientAuthenticateCallsForTest.Load()
	if got := after - before; got != 1 {
		t.Fatalf("Authenticate called %d times for a single request, want 1", got)
	}
}

func TestClientAuthPairRevokeRouteRemoved(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	w := doAdminJSON(t, a, "POST", "/api/v1/extension/pair/revoke", map[string]any{"id": "anything"})
	if w.Code == 200 {
		t.Fatalf("removed route POST /api/v1/extension/pair/revoke returned 200: %s", w.Body.String())
	}
}

func TestClientAuthRedactMstTokenPattern(t *testing.T) {
	tok := "mst_" + strings.Repeat("aB3", 14) + "Z"
	got := redactSecretValues("Authorization: Bearer "+tok+" end", nil)
	if strings.Contains(got, tok) || !strings.Contains(got, "[redacted]") {
		t.Fatalf("expected mst token to be redacted, got %q", got)
	}
	gotDetail := sanitizeErrorDetail("leak=" + tok)
	if strings.Contains(gotDetail, tok) || !strings.Contains(gotDetail, "[redacted]") {
		t.Fatalf("expected sanitizeErrorDetail to redact mst token, got %q", gotDetail)
	}
}
