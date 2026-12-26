package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/auth"
	"github.com/shusfun/mistral/internal/store"
)

func TestRegressionV0212_ExtensionCapabilitiesFastPath(t *testing.T) {
	a := fixtureApp(t)
	extID := "epficbaecbjclndbkkkdoliihpnbdejm"
	extToken := "ext-tok-v0212-cap"
	a.mu.Lock()
	a.config.Engine = `C:\nonexistent\should-not-run-mistralrs.exe`
	a.mu.Unlock()
	if _, err := a.authStore.ImportLegacy([]auth.LegacyGrant{{
		ID:         "grant-cap-1",
		ClientType: auth.ClientTypeBrowserExtension,
		ClientID:   extID,
		Token:      extToken,
		Label:      "Test Ext",
		CreatedAt:  time.Now().UTC(),
	}}); err != nil {
		t.Fatal(err)
	}

	h := a.Handler()
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19820/api/v1/capabilities", nil)
	req.Host = "127.0.0.1:19820"
	req.Header.Set("Origin", "chrome-extension://"+extID)
	req.Header.Set("Authorization", "Bearer "+extToken)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("extension GET /api/v1/capabilities status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode capabilities resp: %v", err)
	}
	if _, hasEngine := payload["engine"]; hasEngine {
		t.Fatalf("extension capabilities response must omit local engine path, got %v", payload["engine"])
	}
	if limits, ok := payload["limits"].(map[string]any); !ok || limits["max_segments"] == nil {
		t.Fatalf("extension capabilities missing limits: %+v", payload)
	}
}

func TestRegressionV0212_GlossaryHardGateBlocksNoisyKeepOriginal(t *testing.T) {
	a := fixtureApp(t)
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("store nil")
	}

	// Put samples so extractCurateCandidates produces candidates including noisy lowercase words and kubernetes.
	samples := []string{
		"The token and train target paged change feat continuous homer kubernetes cluster.",
		"Another token and train target paged change feat continuous homer kubernetes cluster.",
	}
	entriesIn := make([]store.ModelCacheEntry, len(samples))
	for i, s := range samples {
		entriesIn[i] = store.ModelCacheEntry{
			Source:      s,
			Translation: "示例译文" + string(rune('A'+i)),
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "cloud",
			Scope:       "cloud:ch_curate_v0212:model-x:p1",
		}
	}
	if err := st.EnqueueModelCache(entriesIn); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		// Intentionally return prose around a single top-level JSON array to exercise parseCurateJSON fallback too.
		respText := `结果如下：
[
  {"en":"token","translation":"","keep_original":true,"confidence":0.95},
  {"en":"train","translation":"","keep_original":true,"confidence":0.95},
  {"en":"homer","translation":"","keep_original":true,"confidence":0.95},
  {"en":"kubernetes","translation":"","keep_original":true,"confidence":0.95}
]
以上为输出。`
		b, _ := json.Marshal(map[string]any{
			"choices": []map[string]any{
				{"message": map[string]any{"content": respText}},
			},
			"usage": map[string]any{"prompt_tokens": 20, "completion_tokens": 20},
		})
		_, _ = w.Write(b)
	}))
	defer srv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_curate_v0212",
		Label:    "Curate Chan",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  srv.URL,
		APIKey:   "sk-curate-secret-v0212",
		Model:    "claude-sonnet-5",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_curate_v0212"}
	cfg := defaultGlossaryCurateConfig()
	cfg.ChannelID = "ch_curate_v0212"
	cfg.Model = "claude-sonnet-5"
	cfg.AutoAdoptMode = "auto"
	a.config.GlossaryCurate = &cfg
	a.mu.Unlock()

	res := a.runGlossaryCurateSyncOpts(context.Background(), "op_v0212_curate", CurateRunOptions{Manual: true})
	if res.Error != "" {
		t.Fatalf("curate returned error: %q (skipped=%q)", res.Error, res.SkippedReason)
	}
	entries, _, err := st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Source: "auto"})
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]store.GlossaryEntry{}
	for _, e := range entries {
		got[e.ENNorm] = e
	}
	for _, blocked := range []string{"token", "train", "homer"} {
		if e, exists := got[blocked]; exists && e.KeepOriginal {
			t.Fatalf("noisy lowercase word %q must NOT be auto-admitted with keep_original=true: %+v", blocked, e)
		}
	}
	if e, exists := got["kubernetes"]; !exists || !e.KeepOriginal || e.Status != "active" {
		t.Fatalf("whitelisted tech term kubernetes should be admitted with keep_original=true, got=%+v", got)
	}
	batches, err := st.ListGlossaryBatches(5)
	if err != nil || len(batches) == 0 {
		t.Fatalf("expected glossary batch snapshot, err=%v len=%d", err, len(batches))
	}
	if batches[0].Model != "claude-sonnet-5" || batches[0].ChannelID != "ch_curate_v0212" {
		t.Fatalf("batch missing model snapshot: %+v", batches[0])
	}
}

func TestRegressionV0212_StatsPrimaryModelPrefersRequestCountDeterministically(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.Local)
	s := newTranslationStats()
	client := statsClient{Key: "glossary_curate", Type: "glossary_curate", ID: "glossary_curate"}
	// Seed many zero-weight decoy routes so random map iteration order would fail if weight ignores requestCount.
	for _, m := range []string{"aaa-old-1", "aaa-old-2", "aaa-old-3", "aaa-old-4", "aaa-old-5"} {
		s.recordRequest(now, client, "ch_a", m, 1)
	}
	s.recordRequest(now, client, "ch_b", "claude-sonnet-5", 5)

	for i := 0; i < 10; i++ {
		resp := s.query(now, "today", map[string]string{"ch_a": "A", "ch_b": "B"}, nil)
		if resp.TotalRequests != 10 {
			t.Fatalf("TotalRequests = %d, want 10", resp.TotalRequests)
		}
		if len(resp.Clients) != 1 {
			t.Fatalf("expected 1 client, got %d", len(resp.Clients))
		}
		if resp.Clients[0].PrimaryModel != "claude-sonnet-5" {
			t.Fatalf("iter %d: PrimaryModel = %q, want claude-sonnet-5 (routes=%+v)", i, resp.Clients[0].PrimaryModel, resp.Clients[0].Routes)
		}
		if resp.Clients[0].Routes[0].Model != "claude-sonnet-5" {
			t.Fatalf("iter %d: Routes[0].Model = %q, want claude-sonnet-5", i, resp.Clients[0].Routes[0].Model)
		}
	}
}

func TestRegressionV0212_ManualFrequencyReasonIsManualOnly(t *testing.T) {
	a := fixtureApp(t)
	a.mu.Lock()
	cfg := defaultGlossaryCurateConfig()
	cfg.Enabled = true
	cfg.Frequency = "manual"
	a.config.GlossaryCurate = &cfg
	a.mu.Unlock()

	ok, reason := a.shouldAutoCurateNow(time.Now())
	if ok || reason != "manual_only" {
		t.Fatalf("shouldAutoCurateNow manual = (%v, %q), want (false, manual_only)", ok, reason)
	}
}

func TestRegressionV0212_AuditActiveHTTPProtectsManualAndSeed(t *testing.T) {
	a := fixtureApp(t)
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("store nil")
	}
	manual, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
		EN:           "homer",
		TargetLang:   "zh-CN",
		KeepOriginal: true,
		Source:       "manual",
		Status:       "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	seed, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
		EN:          "seedword",
		TargetLang:  "zh-CN",
		Translation: "种子词",
		Source:      "seed",
		Status:      "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	noisy, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
		EN:           "token",
		TargetLang:   "zh-CN",
		KeepOriginal: true,
		Source:       "auto",
		Status:       "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	good, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
		EN:           "kubernetes",
		TargetLang:   "zh-CN",
		KeepOriginal: true,
		Source:       "auto",
		Status:       "active",
	})
	if err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		// Intentionally have AI mistakenly return "keep" for noisy "token" to verify hard gate overrides it.
		items := []map[string]any{
			{"id": noisy.ID, "action": "keep"},
			{"id": good.ID, "action": "keep"},
		}
		rawItems, _ := json.Marshal(items)
		b, _ := json.Marshal(map[string]any{
			"choices": []map[string]any{
				{"message": map[string]any{"content": string(rawItems)}},
			},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 10},
		})
		_, _ = w.Write(b)
	}))
	defer srv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_audit",
		Label:    "Audit Chan",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  srv.URL,
		APIKey:   "sk-audit-secret-v0212",
		Model:    "claude-sonnet-5",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_audit"}
	cfg := defaultGlossaryCurateConfig()
	cfg.ChannelID = "ch_audit"
	cfg.Model = "claude-sonnet-5"
	a.config.GlossaryCurate = &cfg
	a.mu.Unlock()

	rec := doAdminJSON(t, a, http.MethodPost, "/api/v1/glossary/curate/run", map[string]any{"mode": "audit_active"})
	if rec.Code != http.StatusOK {
		t.Fatalf("audit_active status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		OK        bool      `json:"ok"`
		Operation Operation `json:"operation"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	// Wait for operation to finish.
	deadline := time.Now().Add(5 * time.Second)
	var finalOp Operation
	for time.Now().Before(deadline) {
		op, done := a.CompletedOperation(resp.Operation.ID)
		if done {
			finalOp = op
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if finalOp.State != "success" {
		t.Fatalf("audit_active op did not succeed: %+v", finalOp)
	}
	if !strings.Contains(finalOp.Detail, "claude-sonnet-5") {
		t.Fatalf("audit_active op detail missing model name: %q", finalOp.Detail)
	}

	allActive, _, err := st.ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN", Source: "active"})
	if err != nil {
		t.Fatal(err)
	}
	activeIDs := map[int64]bool{}
	for _, e := range allActive {
		activeIDs[e.ID] = true
	}
	if !activeIDs[manual.ID] {
		t.Fatalf("manual entry must NOT be touched by audit_active")
	}
	if !activeIDs[seed.ID] {
		t.Fatalf("seed entry must NOT be touched by audit_active")
	}
	if !activeIDs[good.ID] {
		t.Fatalf("good tech entry kubernetes should remain active")
	}
	if activeIDs[noisy.ID] {
		t.Fatalf("noisy auto keep_original entry token must be rejected by hard gate even if AI returned keep")
	}
}

func TestRegressionV0212_DiagnosticsRedactedAndComplete(t *testing.T) {
	a := fixtureApp(t)
	const apiKey = "sk-super-secret-diag-key-12345"
	extTok, _, err := a.authStore.Issue(auth.IssueRequest{
		ClientType: auth.ClientTypeBrowserExtension,
		ClientID:   "epficbaecbjclndbkkkdoliihpnbdejm",
		Label:      "Diag Ext",
	})
	if err != nil {
		t.Fatal(err)
	}
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_diag",
		Label:    "Diag Chan",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  "https://example.invalid/v1",
		APIKey:   apiKey,
		Model:    "gpt-diag",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.mu.Unlock()

	rec := doAdminJSON(t, a, http.MethodGet, "/api/v1/diagnostics", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("diagnostics status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, secret := range []string{a.token(), apiKey, extTok} {
		if secret != "" && strings.Contains(body, secret) {
			t.Fatalf("diagnostics leaked secret value!")
		}
	}
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"version", "platform", "status", "config", "channels", "route_health", "live", "stats", "clients", "operations", "logs"} {
		if _, ok := payload[key]; !ok {
			t.Fatalf("diagnostics missing expected key %q; keys=%v", key, payload)
		}
	}
}

type mockRouteDesktop struct {
	shown  int
	routes []string
}

func (m *mockRouteDesktop) Ready() bool                                { return true }
func (m *mockRouteDesktop) Show()                                      { m.shown++ }
func (m *mockRouteDesktop) ShowRoute(r string)                         { m.routes = append(m.routes, r) }
func (m *mockRouteDesktop) RefreshMenus()                              {}
func (m *mockRouteDesktop) CheckUpdate(context.Context) (any, error)   { return nil, nil }
func (m *mockRouteDesktop) InstallUpdate(context.Context, string, string) error {
	return nil
}

func TestRegressionV0212_ManagerShowSettingsAlias(t *testing.T) {
	a := fixtureApp(t)
	d := &mockRouteDesktop{}
	a.AttachDesktop(d)

	for _, raw := range []string{"settings", "#settings"} {
		rec := doAdminJSON(t, a, http.MethodPost, "/api/v1/manager/show", map[string]any{"route": raw})
		if rec.Code != http.StatusOK {
			t.Fatalf("manager/show %q status = %d, want 200; body=%s", raw, rec.Code, rec.Body.String())
		}
	}
	if len(d.routes) != 2 || d.routes[0] != "updates" || d.routes[1] != "updates" {
		t.Fatalf("expected settings aliases mapped to updates, got %v", d.routes)
	}
}
