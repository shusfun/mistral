package app

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func doReq(h http.Handler, method, urlStr, body string, headers map[string]string) *httptest.ResponseRecorder {
	var r *http.Request
	if body != "" {
		r = httptest.NewRequest(method, urlStr, strings.NewReader(body))
	} else {
		r = httptest.NewRequest(method, urlStr, nil)
	}
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestPairingBadJSONAndStrictExtensionOrigin(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()
	extOrigin := "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm"

	// 1. Malformed JSON must return 400 invalid_json, NOT create a ticket.
	w := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request", `{not-valid-json`, map[string]string{
		"Origin":       extOrigin,
		"Content-Type": "application/json",
	})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_json") {
		t.Fatalf("bad JSON must return 400 invalid_json, got %d %s", w.Code, w.Body.String())
	}

	// 2. Trailing garbage JSON must return 400 invalid_json.
	w = doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request", `{"version":"0.2.0"} trailing`, map[string]string{
		"Origin":       extOrigin,
		"Content-Type": "application/json",
	})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_json") {
		t.Fatalf("trailing JSON must return 400 invalid_json, got %d %s", w.Code, w.Body.String())
	}

	// 3. Oversized body must return 413.
	huge := `{"version":"` + strings.Repeat("a", 20000) + `"}`
	w = doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request", huge, map[string]string{
		"Origin":       extOrigin,
		"Content-Type": "application/json",
	})
	if w.Code != 413 {
		t.Fatalf("oversized pair request must return 413, got %d %s", w.Code, w.Body.String())
	}

	// 4. browser_extension without chrome-extension:// Origin must be rejected (403).
	w = doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"browser_extension","extension_id":"epficbaecbjclndbkkkdoliihpnbdejm","version":"0.2.0"}`,
		map[string]string{"Content-Type": "application/json"})
	if w.Code != 403 {
		t.Fatalf("browser_extension without Origin must return 403, got %d %s", w.Code, w.Body.String())
	}

	// 5. Overlong client_label / version must return 400.
	w = doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_label":"`+strings.Repeat("x", 200)+`","version":"0.2.0"}`,
		map[string]string{"Origin": extOrigin, "Content-Type": "application/json"})
	if w.Code != 400 {
		t.Fatalf("overlong client_label must return 400, got %d %s", w.Code, w.Body.String())
	}
	w = doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"version":"`+strings.Repeat("1", 100)+`"}`,
		map[string]string{"Origin": extOrigin, "Content-Type": "application/json"})
	if w.Code != 400 {
		t.Fatalf("overlong version must return 400, got %d %s", w.Code, w.Body.String())
	}
}

func TestPairingCapRateLimitPopupCooldownAndPresence(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	// Unpaired t3 client must NOT pollute clientPresence.
	w := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"t3_powertools","client_id":"t3-unpaired-01","version":"1.0.0"}`,
		map[string]string{"Content-Type": "application/json"})
	if w.Code != 200 {
		t.Fatalf("pair request failed: %d %s", w.Code, w.Body.String())
	}
	a.mu.Lock()
	presenceCount := len(a.clientPresence)
	a.mu.Unlock()
	if presenceCount != 0 {
		t.Fatalf("unpaired client must not be recorded in clientPresence, got %d entries", presenceCount)
	}

	// Same client repeated request must NOT pop up desktop window every time.
	var lastShows int
	d := &recordingDesktop{}
	a.AttachDesktop(d)
	for i := 0; i < 3; i++ {
		resp := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
			`{"client_type":"t3_powertools","client_id":"t3-popup-0001","version":"1.0.0"}`,
			map[string]string{"Content-Type": "application/json"})
		if resp.Code != 200 {
			t.Fatalf("repeat request %d failed: %d %s", i, resp.Code, resp.Body.String())
		}
		if i == 0 {
			lastShows = d.shows
		}
	}
	if d.shows != lastShows || lastShows != 1 {
		t.Fatalf("repeated pairing request popped up desktop %d times (want 1)", d.shows)
	}

	// Pending pairings capped at 8 (and global rate limit <= 30/min triggers 429).
	got429 := false
	for i := 0; i < 40; i++ {
		cid := "t3-flood-" + strings.Repeat("0", 4-len(itoa(i))) + itoa(i)
		resp := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
			`{"client_type":"t3_powertools","client_id":"`+cid+`","version":"1.0.0"}`,
			map[string]string{"Content-Type": "application/json"})
		if resp.Code == 429 {
			if resp.Header().Get("Retry-After") == "" {
				t.Fatalf("expected Retry-After header on 429 response")
			}
			got429 = true
			break
		}
	}
	if !got429 {
		t.Fatal("expected 429 when flooding pairing requests")
	}
	a.pairingMu.Lock()
	pendingCount := 0
	for _, tk := range a.pendingPairings {
		if tk.Status == "pending" {
			pendingCount++
		}
	}
	a.pairingMu.Unlock()
	if pendingCount > maxPendingPairings {
		t.Fatalf("pending pairings exceeded cap %d: %d", maxPendingPairings, pendingCount)
	}
}

type recordingDesktop struct {
	shows     int
	lastRoute string
}

func (d *recordingDesktop) Ready() bool                                         { return true }
func (d *recordingDesktop) Show()                                               { d.shows++ }
func (d *recordingDesktop) ShowRoute(route string)                              { d.shows++; d.lastRoute = route }
func (d *recordingDesktop) RefreshMenus()                                       {}
func (d *recordingDesktop) CheckUpdate(context.Context) (any, error)            { return nil, nil }
func (d *recordingDesktop) InstallUpdate(context.Context, string, string) error { return nil }

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestPairingRejectStatusCodes(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	// Reject nonexistent pairing -> 404 pairing_not_found.
	w := doAdminJSON(t, a, "POST", "/api/v1/extension/pair/reject", map[string]any{"request_id": "does-not-exist"})
	if w.Code != 404 || !strings.Contains(w.Body.String(), "pairing_not_found") {
		t.Fatalf("reject unknown pairing want 404 pairing_not_found, got %d %s", w.Code, w.Body.String())
	}

	// Create and approve a pairing, then rejecting it must return 409.
	h := a.Handler()
	reqW := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"t3_powertools","client_id":"t3-reject-001","version":"1.0.0"}`,
		map[string]string{"Content-Type": "application/json"})
	var tk struct {
		RequestID string `json:"request_id"`
	}
	_ = json.Unmarshal(reqW.Body.Bytes(), &tk)
	appW := doAdminJSON(t, a, "POST", "/api/v1/extension/pair/approve", map[string]any{"request_id": tk.RequestID})
	if appW.Code != 200 {
		t.Fatalf("approve failed: %d %s", appW.Code, appW.Body.String())
	}
	rejW := doAdminJSON(t, a, "POST", "/api/v1/extension/pair/reject", map[string]any{"request_id": tk.RequestID})
	if rejW.Code != 409 {
		t.Fatalf("reject already-approved pairing want 409, got %d %s", rejW.Code, rejW.Body.String())
	}
}

func TestClientTokenCannotSeePendingPairingsInStatus(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	// Pair client A.
	reqA := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"t3_powertools","client_id":"t3-client-aaa","version":"1.0.0"}`,
		map[string]string{"Content-Type": "application/json"})
	var tkA struct {
		RequestID string `json:"request_id"`
	}
	_ = json.Unmarshal(reqA.Body.Bytes(), &tkA)
	_ = doAdminJSON(t, a, "POST", "/api/v1/extension/pair/approve", map[string]any{"request_id": tkA.RequestID})
	pollA := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/extension/pair/poll?request_id="+tkA.RequestID, "", nil)
	var outA struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(pollA.Body.Bytes(), &outA)

	// Create pending pairing for client B.
	reqB := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"t3_powertools","client_id":"t3-client-bbb","version":"1.0.0"}`,
		map[string]string{"Content-Type": "application/json"})
	var tkB struct {
		RequestID string `json:"request_id"`
		Code      string `json:"code"`
	}
	_ = json.Unmarshal(reqB.Body.Bytes(), &tkB)

	// Client A queries /api/v1/status — MUST NOT see B's code or request_id or pending_pairings.
	stA := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/status", "", map[string]string{
		"Authorization": "Bearer " + outA.Token,
	})
	if stA.Code != 200 {
		t.Fatalf("client status failed: %d %s", stA.Code, stA.Body.String())
	}
	if strings.Contains(stA.Body.String(), tkB.Code) || strings.Contains(stA.Body.String(), tkB.RequestID) || strings.Contains(stA.Body.String(), `"pending_pairings"`) {
		t.Fatalf("client token leaked pending_pairings in /api/v1/status: %s", stA.Body.String())
	}

	// Admin queries /api/v1/status — MUST still see pending_pairings.
	stAdmin := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/status", "", map[string]string{
		"Authorization": "Bearer " + a.token(),
	})
	if !strings.Contains(stAdmin.Body.String(), tkB.Code) {
		t.Fatalf("admin status must still include pending_pairings: %s", stAdmin.Body.String())
	}
}

func TestLegacyStorageIsolatedInNonStandardDataDir(t *testing.T) {
	// Ensure a fake legacy dir would not be exposed if present? Even without touching host UserConfigDir,
	// if legacy dir exists on this host, isolated temp dir must return exists=false, path="" and reject cleanup with 403.
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	// Create a fake legacy status check against an isolated dir.
	if legacyPath, exists := legacyManagerDirPath(a.dataDir); exists || legacyPath != "" {
		t.Fatalf("isolated data dir must not probe legacy dir, got path=%q exists=%v", legacyPath, exists)
	}

	// Cleanup endpoint must reject isolated data dir with 403.
	w := doAdminJSON(t, a, "POST", "/api/v1/storage/legacy/cleanup", map[string]any{"confirm": true})
	if w.Code != 403 {
		t.Fatalf("legacy cleanup in isolated data dir must return 403, got %d %s", w.Code, w.Body.String())
	}
	_ = bytes.NewReader
	_ = os.MkdirAll
	_ = filepath.Join
}
