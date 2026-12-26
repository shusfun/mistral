package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/auth"
	"github.com/shusfun/mistral/internal/store"
)

func pairTestClientToken(t *testing.T, a *App, clientID string) string {
	t.Helper()
	h := a.Handler()
	req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		strings.NewReader(`{"client_type":"t3_powertools","client_id":"`+clientID+`","version":"1.0.0"}`))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("pair request failed: %d %s", w.Code, w.Body.String())
	}
	var tk struct {
		RequestID string `json:"request_id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &tk); err != nil {
		t.Fatal(err)
	}
	ap := doAdminJSON(t, a, "POST", "/api/v1/extension/pair/approve", map[string]any{"request_id": tk.RequestID})
	if ap.Code != 200 {
		t.Fatalf("pair approve failed: %d %s", ap.Code, ap.Body.String())
	}
	poll := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/extension/pair/poll?request_id="+tk.RequestID, nil)
	pw := httptest.NewRecorder()
	h.ServeHTTP(pw, poll)
	if pw.Code != 200 {
		t.Fatalf("pair poll failed: %d %s", pw.Code, pw.Body.String())
	}
	var out struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(pw.Body.Bytes(), &out); err != nil || out.Token == "" {
		t.Fatalf("poll missing token: %d %s", pw.Code, pw.Body.String())
	}
	return out.Token
}

func TestWI_StatusManagerTokenHintAdminOnly(t *testing.T) {
	a := fixtureApp(t)
	h := a.Handler()
	clientTok := pairTestClientToken(t, a, "wi-hint-client")

	// Admin request must include manager_token_hint matching auth.TokenHint(adminToken).
	reqAdmin := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/status", nil)
	reqAdmin.Header.Set("Authorization", "Bearer "+a.token())
	wAdmin := httptest.NewRecorder()
	h.ServeHTTP(wAdmin, reqAdmin)
	if wAdmin.Code != 200 {
		t.Fatalf("admin status failed: %d %s", wAdmin.Code, wAdmin.Body.String())
	}
	var adminBody map[string]any
	if err := json.Unmarshal(wAdmin.Body.Bytes(), &adminBody); err != nil {
		t.Fatal(err)
	}
	wantHint := auth.TokenHint(a.token())
	if got, _ := adminBody["manager_token_hint"].(string); got != wantHint {
		t.Fatalf("admin status manager_token_hint = %q, want %q", got, wantHint)
	}
	if strings.Contains(wAdmin.Body.String(), a.token()) {
		t.Fatalf("admin status leaked raw manager token!")
	}

	// Client token request must NOT include manager_token_hint.
	reqClient := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/status", nil)
	reqClient.Header.Set("Authorization", "Bearer "+clientTok)
	wClient := httptest.NewRecorder()
	h.ServeHTTP(wClient, reqClient)
	if wClient.Code != 200 {
		t.Fatalf("client status failed: %d %s", wClient.Code, wClient.Body.String())
	}
	var clientBody map[string]any
	if err := json.Unmarshal(wClient.Body.Bytes(), &clientBody); err != nil {
		t.Fatal(err)
	}
	if _, exists := clientBody["manager_token_hint"]; exists {
		t.Fatalf("client token status must not expose manager_token_hint: %v", clientBody["manager_token_hint"])
	}
}

func TestWI_CacheStatsLastWrittenAtJSON(t *testing.T) {
	a := fixtureApp(t)
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("store unavailable")
	}
	if err := st.EnqueueModelCache([]store.ModelCacheEntry{
		{Source: "hello wi", Translation: "你好 wi", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:c1:gpt-4o:p1"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	w := request(t, a, "GET", "/api/v1/cache/stats", "", true)
	if w.Code != 200 {
		t.Fatalf("cache stats failed: %d %s", w.Code, w.Body.String())
	}
	var body struct {
		Scopes []map[string]any `json:"scopes"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Scopes) != 1 {
		t.Fatalf("expected 1 scope, got %+v", body.Scopes)
	}
	raw, _ := body.Scopes[0]["last_written_at"].(string)
	if raw == "" {
		t.Fatalf("expected last_written_at on cache stats scope, got %+v", body.Scopes[0])
	}
	if _, err := time.Parse(time.RFC3339, raw); err != nil {
		t.Fatalf("invalid RFC3339 last_written_at %q: %v", raw, err)
	}
}

func TestWI_UpdateCheckPersistsLastChecked(t *testing.T) {
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	closedA := false
	defer func() {
		if !closedA {
			a.Close()
		}
	}()
	d := &fakeDesktopUpdateCheck{
		ready: true,
		result: map[string]any{
			"available": true,
			"current":   Version,
			"notes":     "release notes",
			"manifest":  map[string]any{"version": "9.8.7", "notes": "release notes"},
		},
	}
	a.AttachDesktop(d)

	// 1. Successful check persists last_checked_at & last_checked_version.
	w := request(t, a, "POST", "/api/v1/update/check", `{}`, true)
	if w.Code != 200 {
		t.Fatalf("update check failed: %d %s", w.Code, w.Body.String())
	}
	stW := request(t, a, "GET", "/api/v1/status", "", true)
	if stW.Code != 200 {
		t.Fatalf("status failed: %d %s", stW.Code, stW.Body.String())
	}
	var stBody struct {
		UpdateResult map[string]any `json:"update_result"`
	}
	if err := json.Unmarshal(stW.Body.Bytes(), &stBody); err != nil {
		t.Fatal(err)
	}
	checkedAt, _ := stBody.UpdateResult["last_checked_at"].(string)
	checkedVer, _ := stBody.UpdateResult["last_checked_version"].(string)
	if checkedAt == "" || checkedVer != "9.8.7" {
		t.Fatalf("expected persisted update_result last_checked_at & version 9.8.7, got %+v", stBody.UpdateResult)
	}
	if _, err := time.Parse(time.RFC3339, checkedAt); err != nil {
		t.Fatalf("invalid RFC3339 last_checked_at %q: %v", checkedAt, err)
	}

	// Reload from disk and verify persistence survives restart.
	closedA = true
	a.Close()
	a2, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a2.Close()
	var stBody2 struct {
		UpdateResult map[string]any `json:"update_result"`
	}
	stW2 := request(t, a2, "GET", "/api/v1/status", "", true)
	if err := json.Unmarshal(stW2.Body.Bytes(), &stBody2); err != nil {
		t.Fatal(err)
	}
	if stBody2.UpdateResult["last_checked_at"] != checkedAt || stBody2.UpdateResult["last_checked_version"] != "9.8.7" {
		t.Fatalf("update check metadata did not survive reload: %+v", stBody2.UpdateResult)
	}

	// 2. Failed check updates last_checked_at and clears last_checked_version.
	d2 := &fakeDesktopUpdateCheck{ready: true, err: errors.New("network down")}
	a2.AttachDesktop(d2)
	wf := request(t, a2, "POST", "/api/v1/update/check", `{}`, true)
	if wf.Code != 502 {
		t.Fatalf("expected 502 on failed check, got %d %s", wf.Code, wf.Body.String())
	}
	var stBody3 struct {
		UpdateResult map[string]any `json:"update_result"`
	}
	stW3 := request(t, a2, "GET", "/api/v1/status", "", true)
	if err := json.Unmarshal(stW3.Body.Bytes(), &stBody3); err != nil {
		t.Fatal(err)
	}
	if got, _ := stBody3.UpdateResult["last_checked_at"].(string); got == "" {
		t.Fatalf("expected last_checked_at after failed check, got %+v", stBody3.UpdateResult)
	}
	if ver, _ := stBody3.UpdateResult["last_checked_version"].(string); ver != "" {
		t.Fatalf("expected empty last_checked_version after failed check, got %q", ver)
	}
}

func TestWI_NewChannelInsertedBeforeLocal(t *testing.T) {
	a := fixtureApp(t)
	// Seed fake local route order ["local"].
	a.mu.Lock()
	a.config.RouteOrder = []string{"local"}
	a.mu.Unlock()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"gpt-4o"}]}`))
	}))
	defer srv.Close()

	w1 := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label":    "Cloud 1",
			"kind":     "llm",
			"protocol": "openai_chat",
			"base_url": srv.URL,
			"model":    "gpt-4o",
			"api_key":  "sk-test-1",
		},
	})
	if w1.Code != 200 {
		t.Fatalf("save channel 1 failed: %d %s", w1.Code, w1.Body.String())
	}
	var r1 struct {
		Channel    ChannelView `json:"channel"`
		RouteOrder []string    `json:"route_order"`
	}
	if err := json.Unmarshal(w1.Body.Bytes(), &r1); err != nil {
		t.Fatal(err)
	}
	if len(r1.RouteOrder) != 2 || r1.RouteOrder[0] != r1.Channel.ID || r1.RouteOrder[1] != "local" {
		t.Fatalf("expected new channel before local, got %v", r1.RouteOrder)
	}

	// Second channel should also be inserted before "local" (i.e. [c1, c2, local]).
	w2 := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label":    "Cloud 2",
			"kind":     "llm",
			"protocol": "openai_chat",
			"base_url": srv.URL,
			"model":    "gpt-4o",
			"api_key":  "sk-test-2",
		},
	})
	if w2.Code != 200 {
		t.Fatalf("save channel 2 failed: %d %s", w2.Code, w2.Body.String())
	}
	var r2 struct {
		Channel    ChannelView `json:"channel"`
		RouteOrder []string    `json:"route_order"`
	}
	if err := json.Unmarshal(w2.Body.Bytes(), &r2); err != nil {
		t.Fatal(err)
	}
	if len(r2.RouteOrder) != 3 || r2.RouteOrder[0] != r1.Channel.ID || r2.RouteOrder[1] != r2.Channel.ID || r2.RouteOrder[2] != "local" {
		t.Fatalf("expected [c1, c2, local], got %v", r2.RouteOrder)
	}

	// When "local" is absent, new channel should append at the end.
	a.mu.Lock()
	a.config.RouteOrder = []string{r1.Channel.ID, r2.Channel.ID}
	a.mu.Unlock()
	w3 := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label":    "Cloud 3",
			"kind":     "llm",
			"protocol": "openai_chat",
			"base_url": srv.URL,
			"model":    "gpt-4o",
			"api_key":  "sk-test-3",
		},
	})
	if w3.Code != 200 {
		t.Fatalf("save channel 3 failed: %d %s", w3.Code, w3.Body.String())
	}
	var r3 struct {
		Channel    ChannelView `json:"channel"`
		RouteOrder []string    `json:"route_order"`
	}
	if err := json.Unmarshal(w3.Body.Bytes(), &r3); err != nil {
		t.Fatal(err)
	}
	if len(r3.RouteOrder) != 3 || r3.RouteOrder[2] != r3.Channel.ID {
		t.Fatalf("expected append when local absent, got %v", r3.RouteOrder)
	}
}

func TestWI_ExpiredPairingsExcluded(t *testing.T) {
	a := fixtureApp(t)
	now := time.Now().UTC()
	a.pairingMu.Lock()
	if a.pendingPairings == nil {
		a.pendingPairings = make(map[string]*PairingTicket)
	}
	a.pendingPairings["req-expired"] = &PairingTicket{
		RequestID:  "req-expired",
		Code:       "111111",
		Status:     "pending",
		ClientType: clientTypeT3PowerTools,
		ClientID:   "expired-client",
		CreatedAt:  now.Add(-10 * time.Minute),
		ExpiresAt:  now.Add(-1 * time.Second),
	}
	a.pendingPairings["req-exact"] = &PairingTicket{
		RequestID:  "req-exact",
		Code:       "222222",
		Status:     "pending",
		ClientType: clientTypeT3PowerTools,
		ClientID:   "exact-client",
		CreatedAt:  now.Add(-5 * time.Minute),
		ExpiresAt:  now,
	}
	a.pendingPairings["req-active"] = &PairingTicket{
		RequestID:  "req-active",
		Code:       "333333",
		Status:     "pending",
		ClientType: clientTypeT3PowerTools,
		ClientID:   "active-client",
		CreatedAt:  now,
		ExpiresAt:  now.Add(5 * time.Minute),
	}
	a.pairingMu.Unlock()

	if _, ok := a.PendingPairing("req-expired"); ok {
		t.Fatalf("PendingPairing returned expired ticket")
	}
	if _, ok := a.PendingPairing("req-exact"); ok {
		t.Fatalf("PendingPairing returned ticket at exact expiry boundary")
	}
	if tk, ok := a.PendingPairing("req-active"); !ok || tk.RequestID != "req-active" {
		t.Fatalf("PendingPairing should return active ticket, got ok=%v tk=%+v", ok, tk)
	}

	// /api/v1/status
	stW := request(t, a, "GET", "/api/v1/status", "", true)
	if stW.Code != 200 {
		t.Fatalf("status failed: %d %s", stW.Code, stW.Body.String())
	}
	if strings.Contains(stW.Body.String(), "req-expired") || strings.Contains(stW.Body.String(), "req-exact") || !strings.Contains(stW.Body.String(), "req-active") {
		t.Fatalf("/api/v1/status returned unexpected pending_pairings: %s", stW.Body.String())
	}

	// SSE status frame
	sseBytes := a.buildSSEStatusData(true)
	sseStr := string(sseBytes)
	if strings.Contains(sseStr, "req-expired") || strings.Contains(sseStr, "req-exact") || !strings.Contains(sseStr, "req-active") {
		t.Fatalf("SSE status frame returned unexpected pending_pairings: %s", sseStr)
	}
}

func TestWI_SettingsResetEndpoint(t *testing.T) {
	a := fixtureApp(t)
	h := a.Handler()
	clientTok := pairTestClientToken(t, a, "wi-reset-client")

	// Seed non-default resettable settings AND excluded state.
	origToken := a.token()
	a.mu.Lock()
	a.config.Theme = "dark"
	a.config.Language = "en-US"
	a.config.Backend = "cpu"
	a.config.AutoStart = false
	a.config.IdleMinutes = 99
	a.config.Mirrors = []string{"https://mirror.example.com"}
	a.config.MaxRunningDeployments = 4
	a.config.ColdStartFastlane = false
	a.config.CacheFallbackAny = false
	a.config.DefaultTargetLang = "ja"
	a.config.ProtectedTerms = []string{"KeepMe"}
	a.config.CacheBudgetBytes = 64 << 20
	a.config.ScreenshotHotkey = "Ctrl+Alt+T"
	a.config.CloudImageConfirmed = true
	a.config.Channels = []Channel{{ID: "ch_keep", Label: "Keep", Kind: "llm", Protocol: "openai_chat", BaseURL: "https://api.example.com", Model: "m1", APIKey: "sk-keep", Enabled: true}}
	a.config.RouteOrder = []string{"ch_keep", "local"}
	a.mu.Unlock()
	if err := a.save(); err != nil {
		t.Fatal(err)
	}

	// Client token must be rejected with 403.
	reqCli := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/settings/reset", strings.NewReader(`{}`))
	reqCli.Header.Set("Authorization", "Bearer "+clientTok)
	reqCli.Header.Set("Content-Type", "application/json")
	wCli := httptest.NewRecorder()
	h.ServeHTTP(wCli, reqCli)
	if wCli.Code != 403 {
		t.Fatalf("expected 403 for client token on settings/reset, got %d %s", wCli.Code, wCli.Body.String())
	}

	// Admin token resets settings.
	w := doAdminJSON(t, a, "POST", "/api/v1/settings/reset", map[string]any{})
	if w.Code != 200 {
		t.Fatalf("settings/reset failed: %d %s", w.Code, w.Body.String())
	}
	var resp struct {
		Settings Config `json:"settings"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	s := resp.Settings
	if s.Theme != "system" || s.Backend != "auto" || !s.AutoStart || s.IdleMinutes != 30 ||
		len(s.Mirrors) != 0 || s.MaxRunningDeployments != 0 || !s.ColdStartFastlane ||
		!s.CacheFallbackAny || s.DefaultTargetLang != "zh-CN" ||
		s.CacheBudgetBytes != store.DefaultModelBudgetBytes || s.ScreenshotHotkey != "" {
		t.Fatalf("resettable settings not restored to defaults: %+v", s)
	}
	// Excluded fields must be preserved.
	if s.Language != "en-US" {
		t.Fatalf("language should be preserved, got %q", s.Language)
	}
	if len(s.ProtectedTerms) != 1 || s.ProtectedTerms[0] != "KeepMe" {
		t.Fatalf("protected_terms should be preserved, got %v", s.ProtectedTerms)
	}
	if len(s.RouteOrder) != 2 || s.RouteOrder[0] != "ch_keep" || s.RouteOrder[1] != "local" {
		t.Fatalf("route_order should be preserved, got %v", s.RouteOrder)
	}
	if a.token() != origToken {
		t.Fatalf("admin token must not change")
	}
	a.mu.Lock()
	chLen := len(a.config.Channels)
	confirmed := a.config.CloudImageConfirmed
	a.mu.Unlock()
	if chLen != 1 {
		t.Fatalf("channels must be preserved, got %d", chLen)
	}
	if confirmed {
		t.Fatalf("cloud_image_confirmed should be reset to false")
	}
}
