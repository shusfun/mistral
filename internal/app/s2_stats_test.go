package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func pairClientToken(t *testing.T, a *App, clientType, clientID, origin string) string {
	t.Helper()
	h := a.Handler()
	payload := map[string]any{
		"client_type":  clientType,
		"client_id":    clientID,
		"client_label": clientType + ":" + clientID,
		"version":      "1.0.0",
	}
	b, _ := json.Marshal(payload)
	req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/pair/request", bytes.NewReader(b))
	req.Host = "127.0.0.1:19820"
	req.Header.Set("Content-Type", "application/json")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("pair request failed: %d %s", w.Code, w.Body.String())
	}
	var ticket struct {
		RequestID string `json:"request_id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &ticket); err != nil {
		t.Fatal(err)
	}
	approveW := doAdminJSON(t, a, "POST", "/api/v1/extension/pair/approve", map[string]any{"request_id": ticket.RequestID})
	if approveW.Code != 200 {
		t.Fatalf("pair approve failed: %d %s", approveW.Code, approveW.Body.String())
	}
	pollReq := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/extension/pair/poll?request_id="+ticket.RequestID, nil)
	pollReq.Host = "127.0.0.1:19820"
	if origin != "" {
		pollReq.Header.Set("Origin", origin)
	}
	pollW := httptest.NewRecorder()
	h.ServeHTTP(pollW, pollReq)
	var pollOut struct {
		Status string `json:"status"`
		Token  string `json:"token"`
	}
	if err := json.Unmarshal(pollW.Body.Bytes(), &pollOut); err != nil || pollOut.Token == "" {
		t.Fatalf("pair poll failed: %d %s", pollW.Code, pollW.Body.String())
	}
	return pollOut.Token
}

func TestS2StatsByClientAndFallbackAndCacheVerbatim(t *testing.T) {
	a := fixtureApp(t)
	h := a.Handler()

	// Cloud server returns 429 so stream falls back to local.
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"message":"rate limit"}}`))
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_s2fail",
		Label:    "S2 Cloud",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-s2-secret",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_s2fail", "local"}
	a.config.ColdStartFastlane = false
	a.mu.Unlock()

	t3Tok := pairClientToken(t, a, "t3_powertools", "t3-s2-client", "")
	extOrigin := "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm"
	extTok := pairClientToken(t, a, "browser_extension", "epficbaecbjclndbkkkdoliihpnbdejm", extOrigin)

	// 1) t3_powertools sends one normal segment (cloud fails -> local succeeds => fallback=1 + cloud failure recorded)
	//    and one verbatim code block.
	reqBody1 := `{"segments":[{"index":0,"source":"Hello S2 fallback world"},{"index":1,"source":"` + "```go\\nfmt.Println(1)\\n```" + `"}],"source_lang":"en","target_lang":"zh-CN"}`
	req1 := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", strings.NewReader(reqBody1))
	req1.Host = "127.0.0.1:19820"
	req1.Header.Set("Authorization", "Bearer "+t3Tok)
	req1.Header.Set("Content-Type", "application/json")
	w1 := httptest.NewRecorder()
	h.ServeHTTP(w1, req1)
	if w1.Code != 200 {
		t.Fatalf("t3 stream failed: %d %s", w1.Code, w1.Body.String())
	}

	// 2) browser_extension sends the same segment (cache hit!) and one fresh segment.
	reqBody2 := `{"segments":[{"index":0,"source":"Hello S2 fallback world"},{"index":1,"source":"Extension fresh line"}],"source_lang":"en","target_lang":"zh-CN"}`
	req2 := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", strings.NewReader(reqBody2))
	req2.Host = "127.0.0.1:19820"
	req2.Header.Set("Origin", extOrigin)
	req2.Header.Set("Authorization", "Bearer "+extTok)
	req2.Header.Set("Content-Type", "application/json")
	w2 := httptest.NewRecorder()
	h.ServeHTTP(w2, req2)
	if w2.Code != 200 {
		t.Fatalf("ext stream failed: %d %s", w2.Code, w2.Body.String())
	}

	// 3) Unauthenticated request to /api/v1/stats MUST return 401; authenticated client grants MUST return 403 insufficient_scope (ADR 0026).
	for _, tc := range []struct {
		hdr    string
		origin string
		want   int
	}{
		{"", "", http.StatusUnauthorized},
		{"Bearer " + t3Tok, "", http.StatusForbidden},
		{"Bearer " + extTok, extOrigin, http.StatusForbidden},
	} {
		uReq := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/stats?window=today", nil)
		uReq.Host = "127.0.0.1:19820"
		if tc.hdr != "" {
			uReq.Header.Set("Authorization", tc.hdr)
		}
		if tc.origin != "" {
			uReq.Header.Set("Origin", tc.origin)
		}
		uW := httptest.NewRecorder()
		h.ServeHTTP(uW, uReq)
		if uW.Code != tc.want {
			t.Fatalf("expected %d for auth=%q origin=%q, got %d %s", tc.want, tc.hdr, tc.origin, uW.Code, uW.Body.String())
		}
	}

	// 4) Admin queries /api/v1/stats.
	adminReq := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/stats?window=today", nil)
	adminReq.Host = "127.0.0.1:19820"
	adminReq.Header.Set("Authorization", "Bearer "+a.token())
	adminW := httptest.NewRecorder()
	h.ServeHTTP(adminW, adminReq)
	if adminW.Code != 200 {
		t.Fatalf("stats failed: %d %s", adminW.Code, adminW.Body.String())
	}
	var resp StatsResponse
	if err := json.Unmarshal(adminW.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode stats: %v (%s)", err, adminW.Body.String())
	}

	var t3, ext *ClientStatsView
	for i := range resp.Clients {
		switch resp.Clients[i].ClientKey {
		case "t3_powertools:t3-s2-client":
			t3 = &resp.Clients[i]
		case "browser_extension:epficbaecbjclndbkkkdoliihpnbdejm":
			ext = &resp.Clients[i]
		}
	}
	if t3 == nil || ext == nil {
		t.Fatalf("expected both clients in stats, got %+v", resp.Clients)
	}
	// Per Contract B ("segments = 走到终态的全部翻译段"): fallback success counts as terminal success on client,
	// while the failed attempt remains recorded under the primary route (ch_s2fail).
	if t3.SuccessCount != 1 || t3.FallbackCount != 1 || t3.FailureCount != 0 || t3.VerbatimCount != 1 || t3.TotalSegments != 2 {
		t.Fatalf("unexpected t3 stats: %+v", *t3)
	}
	if len(t3.Errors) != 0 {
		t.Fatalf("expected no terminal errors on t3, got %+v", t3.Errors)
	}
	cloudRoute := findRouteStat(t3, "ch_s2fail")
	if cloudRoute == nil || cloudRoute.FailureCount != 1 || cloudRoute.Errors["cloud_rate_limited"] != 1 {
		t.Fatalf("expected cloud_rate_limited=1 on ch_s2fail route, got %+v", cloudRoute)
	}
	if ext.CacheHits < 1 || ext.SuccessCount < 1 {
		t.Fatalf("unexpected ext stats (need cache hit + success): %+v", *ext)
	}
}

func TestS2StatsCacheAndVerbatimExcludedFromLatency(t *testing.T) {
	st := newTranslationStats()
	now := time.Now()
	client := statsClient{Key: "manager", Type: "manager", ID: "manager"}
	st.recordCacheHit(now, client, "cache", "", "hello world")
	st.recordVerbatim(now, client, "```js\n1\n```")
	st.recordTerm(now, client, "OpenAI")

	snap := st.query(now, "today", nil, nil)
	if len(snap.Clients) != 1 {
		t.Fatalf("expected 1 client, got %d", len(snap.Clients))
	}
	c := snap.Clients[0]
	if c.CacheHits != 1 || c.VerbatimCount != 1 || c.TermKept != 1 {
		t.Fatalf("unexpected non-model counts: %+v", c)
	}
	if c.P50Ms != 0 || c.P95Ms != 0 {
		t.Fatalf("cache/verbatim/term must not affect latency histogram, got p50=%d p95=%d", c.P50Ms, c.P95Ms)
	}
}

func TestS2StatsBoundsAndHourRollover(t *testing.T) {
	st := newTranslationStats()
	base := time.Now().Truncate(time.Hour)

	// Insert 60 distinct hours -> only latest 48 retained.
	for i := 59; i >= 0; i-- {
		ts := base.Add(-time.Duration(i) * time.Hour)
		st.recordSuccess(ts, statsClient{Key: "manager", Type: "manager", ID: "manager"}, "local", "m1", "hi", 120, false)
	}
	if got := st.hourCount(); got > maxStatHours {
		t.Fatalf("expected at most %d hour buckets, got %d", maxStatHours, got)
	}
	if got := st.hourCount(); got != maxStatHours {
		t.Fatalf("expected exactly %d hour buckets, got %d", maxStatHours, got)
	}

	// Insert 80 distinct client×route combos -> capped at maxStatCombos + "other".
	st2 := newTranslationStats()
	for i := 0; i < 80; i++ {
		ck := statsClient{
			Key:  fmt.Sprintf("t3_powertools:client-%02d", i),
			Type: "t3_powertools",
			ID:   fmt.Sprintf("client-%02d", i),
		}
		st2.recordSuccess(base, ck, fmt.Sprintf("ch_%02d", i), "model-x", "segment text", 200, false)
	}
	if st2.comboCount() > maxStatCombos {
		t.Fatalf("combo count exceeded cap %d: got %d", maxStatCombos, st2.comboCount())
	}
	if st2.bucketCount() > maxStatHours*(maxStatCombos+1) {
		t.Fatalf("bucket count exceeded bound: %d", st2.bucketCount())
	}
	snap := st2.query(base, "today", nil, nil)
	foundOther := false
	var totalSuccess int64
	for _, c := range snap.Clients {
		totalSuccess += c.SuccessCount
		if c.ClientKey == statsOtherKey {
			foundOther = true
		}
	}
	if !foundOther {
		t.Fatalf("expected overflow combos folded into %q", statsOtherKey)
	}
	if totalSuccess != 80 {
		t.Fatalf("expected total success=80 after folding, got %d", totalSuccess)
	}

	// Also verify error code cap (top 8 named + "other").
	st3 := newTranslationStats()
	ck := statsClient{Key: "api", Type: "api", ID: "api"}
	for i := 0; i < 12; i++ {
		st3.recordFailure(base, ck, "ch_1", "m", fmt.Sprintf("err_%02d", i))
	}
	s3 := st3.query(base, "today", nil, nil)
	if len(s3.Clients) != 1 {
		t.Fatalf("expected 1 client")
	}
	if s3.Clients[0].Errors["other"] != 4 {
		t.Fatalf("expected 4 overflow errors under 'other', got %+v", s3.Clients[0].Errors)
	}
}

func TestS2StatsPersistenceIdleZeroWriteAndRestart(t *testing.T) {
	dir := t.TempDir()
	a1, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	st := a1.ensureTranslationStore()
	if st == nil {
		t.Fatal("translation store unavailable")
	}
	stats1 := a1.ensureStats()
	writesBefore := st.WriteCount()

	// Idle flush MUST NOT write to SQLite.
	if err := stats1.flush(st, time.Now()); err != nil {
		t.Fatal(err)
	}
	if got := st.WriteCount(); got != writesBefore {
		t.Fatalf("idle flush wrote to sqlite: before=%d after=%d", writesBefore, got)
	}

	// Record data -> dirty flush writes once.
	now := time.Now()
	stats1.recordSuccess(now, statsClient{Key: "t3_powertools:persist-1", Type: "t3_powertools", ID: "persist-1"}, "local", "hy-mt", "persist me", 300, true)
	stats1.recordFailure(now, statsClient{Key: "t3_powertools:persist-1", Type: "t3_powertools", ID: "persist-1"}, "ch_cloud1", "gpt-5", "cloud_rate_limited")
	a1.Close()

	// Reopen on the same data directory and confirm data survived restart.
	a2, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a2.Close()
	snap := a2.ensureStats().query(now, "today", nil, nil)
	if len(snap.Clients) != 1 {
		t.Fatalf("expected persisted client after restart, got %+v", snap.Clients)
	}
	c := snap.Clients[0]
	if c.ClientKey != "t3_powertools:persist-1" || c.SuccessCount != 1 || c.FallbackCount != 1 || c.FailureCount != 1 {
		t.Fatalf("unexpected persisted stats: %+v", c)
	}
	if c.Errors["cloud_rate_limited"] != 1 {
		t.Fatalf("expected persisted error code, got %+v", c.Errors)
	}

	// Idle flush after reload MUST NOT write either.
	st2 := a2.ensureTranslationStore()
	w2 := st2.WriteCount()
	if err := a2.ensureStats().flush(st2, now); err != nil {
		t.Fatal(err)
	}
	if st2.WriteCount() != w2 {
		t.Fatalf("idle flush after reload wrote to sqlite: before=%d after=%d", w2, st2.WriteCount())
	}
}

func TestS2StatsWindowAggregation(t *testing.T) {
	a := fixtureApp(t)
	now := time.Date(2026, 12, 24, 10, 30, 0, 0, time.Local)
	stats := a.ensureStats()
	c := statsClient{Key: "manager", Type: "manager", ID: "manager"}

	// Current hour (10:00), 3 hours ago (07:00, still today), 20 hours ago (yesterday), 36 hours ago (in 48h only).
	stats.recordSuccess(now, c, "local", "m", "a", 100, false)
	stats.recordSuccess(now.Add(-3*time.Hour), c, "local", "m", "bb", 200, false)
	stats.recordSuccess(now.Add(-20*time.Hour), c, "local", "m", "ccc", 400, false)
	stats.recordSuccess(now.Add(-36*time.Hour), c, "local", "m", "dddd", 800, false)

	check := func(window string, want int64) {
		t.Helper()
		snap := stats.query(now, window, nil, nil)
		if snap.TotalSegments != want {
			t.Fatalf("window=%s: want total_segments=%d, got %d", window, want, snap.TotalSegments)
		}
	}
	check("1h", 1)
	check("today", 2)
	check("24h", 3)
	check("48h", 4)
}
