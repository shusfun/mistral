package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"testing"
	"time"
)

func setupTwoCloudChannels(t *testing.T, a *App, primaryURL, backupURL string) (string, string) {
	t.Helper()
	save := func(label, url string) string {
		body, _ := json.Marshal(map[string]any{
			"channel": map[string]any{
				"label":    label,
				"kind":     "llm",
				"protocol": "openai_chat",
				"base_url": url,
				"api_key":  "sk-loopback-wg",
				"model":    "fake-wg",
				"enabled":  true,
			},
		})
		w := request(t, a, "POST", "/api/v1/channels/save", string(body), true)
		if w.Code != 200 {
			t.Fatalf("save %s failed: %d %s", label, w.Code, w.Body.String())
		}
		var saved struct {
			Channel struct {
				ID string `json:"id"`
			} `json:"channel"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &saved); err != nil || saved.Channel.ID == "" {
			t.Fatalf("invalid saved %s: %v %s", label, err, w.Body.String())
		}
		return saved.Channel.ID
	}
	primaryID := save("WG Primary", primaryURL)
	backupID := save("WG Backup", backupURL)
	orderBody, _ := json.Marshal(map[string]any{"route_order": []string{primaryID, backupID}})
	wo := request(t, a, "POST", "/api/v1/channels/order", string(orderBody), true)
	if wo.Code != 200 {
		t.Fatalf("set route_order failed: %d %s", wo.Code, wo.Body.String())
	}
	return primaryID, backupID
}

func fetchLiveSnapshotJSON(t *testing.T, a *App) LiveSnapshot {
	t.Helper()
	w := request(t, a, "GET", "/api/v1/overview/live", "", true)
	if w.Code != 200 {
		t.Fatalf("GET /api/v1/overview/live failed: %d %s", w.Code, w.Body.String())
	}
	var snap LiveSnapshot
	if err := json.Unmarshal(w.Body.Bytes(), &snap); err != nil {
		t.Fatalf("decode live snapshot: %v", err)
	}
	return snap
}

func fetchStatsJSON(t *testing.T, a *App, window string) StatsResponse {
	t.Helper()
	w := request(t, a, "GET", "/api/v1/stats?window="+window, "", true)
	if w.Code != 200 {
		t.Fatalf("GET /api/v1/stats failed: %d %s", w.Code, w.Body.String())
	}
	var resp StatsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode stats: %v", err)
	}
	return resp
}

func findRouteStat(c *ClientStatsView, routeID string) *RouteStatsView {
	for i := range c.Routes {
		if c.Routes[i].RouteID == routeID {
			return &c.Routes[i]
		}
	}
	return nil
}

func TestStatsTerminalOutcomeFallback8Segments(t *testing.T) {
	a := fixtureApp(t)
	failSrv := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"message":"primary down"}}`))
	})
	okSrv := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		o2WriteOpenAIResp(w, "备用译文")
	})
	primaryID, backupID := setupTwoCloudChannels(t, a, failSrv.URL+"/v1", okSrv.URL+"/v1")

	for i := 0; i < 8; i++ {
		body, _ := json.Marshal(map[string]any{
			"text":        fmt.Sprintf("WG fallback sentence number %d", i),
			"source_lang": "en",
			"target_lang": "zh-CN",
		})
		w := request(t, a, "POST", "/api/v1/translate", string(body), true)
		if w.Code != 200 {
			t.Fatalf("segment %d expected 200 via backup, got %d %s", i, w.Code, w.Body.String())
		}
	}

	snap := fetchLiveSnapshotJSON(t, a)
	wantWin := TranslationWindow{Segments: 8, Successes: 8, Failures: 0, CacheHits: 0}
	if snap.SinceStart.TranslationWindow != wantWin {
		t.Errorf("since_start = %+v, want %+v", snap.SinceStart.TranslationWindow, wantWin)
	}
	if snap.Window1h != wantWin {
		t.Errorf("window_1h = %+v, want %+v", snap.Window1h, wantWin)
	}
	if snap.Window1m.Segments != 8 || snap.Window1m.Successes != 8 || snap.Window1m.Failures != 0 || snap.Window1m.Fallbacks != 8 {
		t.Errorf("window_1m = %+v, want segments=8 successes=8 failures=0 fallbacks=8", snap.Window1m)
	}
	if len(snap.RecentSegments) != 8 {
		t.Errorf("recent_segments len = %d, want 8", len(snap.RecentSegments))
	}
	for i, ev := range snap.RecentSegments {
		if !ev.Fallback || ev.RouteID != backupID || ev.Error != "" {
			t.Errorf("recent_segments[%d] = %+v, want fallback=true route_id=%s error=\"\"", i, ev, backupID)
		}
	}

	stats := fetchStatsJSON(t, a, "today")
	if len(stats.Clients) != 1 {
		t.Fatalf("expected 1 client, got %d", len(stats.Clients))
	}
	c := &stats.Clients[0]
	if c.SuccessCount != 8 || c.FailureCount != 0 || c.FallbackCount != 8 || c.TotalSegments != 8 {
		t.Errorf("client stats = %+v, want success=8 failure=0 fallback=8 total=8", *c)
	}
	if c.SuccessRate == nil || *c.SuccessRate != 1.0 {
		t.Errorf("client success_rate = %v, want 1.0", c.SuccessRate)
	}
	rPrimary := findRouteStat(c, primaryID)
	rBackup := findRouteStat(c, backupID)
	if rPrimary == nil || rPrimary.FailureCount != 8 {
		t.Errorf("primary route stat = %+v, want failure_count=8", rPrimary)
	}
	if rBackup == nil || rBackup.SuccessCount != 8 || rBackup.FallbackCount != 8 {
		t.Errorf("backup route stat = %+v, want success_count=8 fallback_count=8", rBackup)
	}
}

func TestStatsTerminalOutcomeAllRoutesFail5Segments(t *testing.T) {
	a := fixtureApp(t)
	failSrv1 := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"message":"primary down"}}`))
	})
	failSrv2 := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`{"error":{"message":"backup down"}}`))
	})
	primaryID, backupID := setupTwoCloudChannels(t, a, failSrv1.URL+"/v1", failSrv2.URL+"/v1")

	for i := 0; i < 5; i++ {
		body, _ := json.Marshal(map[string]any{
			"text":        fmt.Sprintf("WG all-fail sentence number %d", i),
			"source_lang": "en",
			"target_lang": "zh-CN",
		})
		w := request(t, a, "POST", "/api/v1/translate", string(body), true)
		if w.Code != 503 {
			t.Fatalf("segment %d expected 503 when all routes fail, got %d %s", i, w.Code, w.Body.String())
		}
	}

	snap := fetchLiveSnapshotJSON(t, a)
	wantWin := TranslationWindow{Segments: 5, Successes: 0, Failures: 5, CacheHits: 0}
	if snap.SinceStart.TranslationWindow != wantWin {
		t.Errorf("since_start = %+v, want %+v", snap.SinceStart.TranslationWindow, wantWin)
	}
	if snap.Window1h != wantWin {
		t.Errorf("window_1h = %+v, want %+v", snap.Window1h, wantWin)
	}
	if snap.Window1m.Segments != 5 || snap.Window1m.Successes != 0 || snap.Window1m.Failures != 5 {
		t.Errorf("window_1m = %+v, want segments=5 successes=0 failures=5", snap.Window1m)
	}
	if len(snap.RecentSegments) != 5 {
		t.Errorf("recent_segments len = %d, want 5", len(snap.RecentSegments))
	}

	stats := fetchStatsJSON(t, a, "today")
	if len(stats.Clients) != 1 {
		t.Fatalf("expected 1 client, got %d", len(stats.Clients))
	}
	c := &stats.Clients[0]
	if c.SuccessCount != 0 || c.FailureCount != 5 || c.TotalSegments != 5 {
		t.Errorf("client stats = %+v, want success=0 failure=5 total=5", *c)
	}
	rPrimary := findRouteStat(c, primaryID)
	rBackup := findRouteStat(c, backupID)
	if rPrimary == nil || rPrimary.FailureCount != 5 {
		t.Errorf("primary route stat = %+v, want failure_count=5", rPrimary)
	}
	if rBackup == nil || rBackup.FailureCount != 5 {
		t.Errorf("backup route stat = %+v, want failure_count=5", rBackup)
	}
}

func TestStatsTerminalOutcomeStreamBatchAllFail(t *testing.T) {
	a := fixtureApp(t)
	failSrv1 := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"message":"primary down"}}`))
	})
	failSrv2 := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`{"error":{"message":"backup down"}}`))
	})
	primaryID, backupID := setupTwoCloudChannels(t, a, failSrv1.URL+"/v1", failSrv2.URL+"/v1")

	body, _ := json.Marshal(map[string]any{
		"segments": []map[string]any{
			{"index": 0, "source": "Stream fail one"},
			{"index": 1, "source": "Stream fail two"},
			{"index": 2, "source": "Stream fail three"},
		},
		"source_lang": "en",
		"target_lang": "zh-CN",
	})
	w := request(t, a, "POST", "/api/v1/translate/stream", string(body), true)
	if w.Code != 200 {
		t.Fatalf("stream request failed: %d %s", w.Code, w.Body.String())
	}

	snap := fetchLiveSnapshotJSON(t, a)
	if snap.SinceStart.Segments != 3 || snap.SinceStart.Failures != 3 || snap.SinceStart.Successes != 0 {
		t.Errorf("since_start = %+v, want segments=3 failures=3 successes=0", snap.SinceStart.TranslationWindow)
	}
	if len(snap.RecentSegments) != 3 {
		t.Errorf("recent_segments len = %d, want 3", len(snap.RecentSegments))
	}

	stats := fetchStatsJSON(t, a, "today")
	if len(stats.Clients) != 1 {
		t.Fatalf("expected 1 client, got %d", len(stats.Clients))
	}
	c := &stats.Clients[0]
	if c.FailureCount != 3 || c.TotalSegments != 3 {
		t.Errorf("client stats = %+v, want failure=3 total=3", *c)
	}
	if rp := findRouteStat(c, primaryID); rp == nil || rp.FailureCount != 3 {
		t.Errorf("primary route = %+v, want failure_count=3", rp)
	}
	if rb := findRouteStat(c, backupID); rb == nil || rb.FailureCount != 3 {
		t.Errorf("backup route = %+v, want failure_count=3", rb)
	}
}

func TestRouteHealthLastLatencyOverAPI(t *testing.T) {
	a := fixtureApp(t)
	var failNext bool
	srv := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		if failNext {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"message":"down"}}`))
			return
		}
		time.Sleep(35 * time.Millisecond)
		o2WriteOpenAIResp(w, "延迟测试译文")
	})
	chID := o2SetupCloudChannel(t, a, srv.URL+"/v1", "fake-o2")

	reqBody, _ := json.Marshal(map[string]any{
		"text":        "Measure route latency",
		"source_lang": "en",
		"target_lang": "zh-CN",
	})
	if w := request(t, a, "POST", "/api/v1/translate", string(reqBody), true); w.Code != 200 {
		t.Fatalf("translate failed: %d %s", w.Code, w.Body.String())
	}

	readRouteHealth := func(path string) map[string]any {
		t.Helper()
		w := request(t, a, "GET", path, "", true)
		if w.Code != 200 {
			t.Fatalf("GET %s failed: %d %s", path, w.Code, w.Body.String())
		}
		var doc struct {
			RouteHealth map[string]map[string]any `json:"route_health"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &doc); err != nil {
			t.Fatalf("decode %s: %v", path, err)
		}
		rh, ok := doc.RouteHealth[chID]
		if !ok {
			t.Fatalf("%s missing route_health[%s]", path, chID)
		}
		return rh
	}

	liveRH := readRouteHealth("/api/v1/overview/live")
	statusRH := readRouteHealth("/api/v1/status")
	for name, rh := range map[string]map[string]any{"live": liveRH, "status": statusRH} {
		lat, ok := rh["last_latency_ms"].(float64)
		if !ok || lat <= 0 {
			t.Errorf("%s route_health[%s].last_latency_ms = %v, want > 0", name, chID, rh["last_latency_ms"])
		}
		ts, ok := rh["last_success_at"].(string)
		if !ok || ts == "" {
			t.Errorf("%s route_health[%s].last_success_at = %v, want RFC3339 string", name, chID, rh["last_success_at"])
		} else if _, err := time.Parse(time.RFC3339, ts); err != nil {
			t.Errorf("%s route_health[%s].last_success_at = %q invalid RFC3339: %v", name, chID, ts, err)
		}
	}

	// Failure must NOT overwrite last_latency_ms or last_success_at.
	prevLat := liveRH["last_latency_ms"]
	prevTS := liveRH["last_success_at"]
	failNext = true
	reqBody2, _ := json.Marshal(map[string]any{
		"text":        "Trigger route failure after latency measurement",
		"source_lang": "en",
		"target_lang": "zh-CN",
	})
	_ = request(t, a, "POST", "/api/v1/translate", string(reqBody2), true)

	afterRH := readRouteHealth("/api/v1/overview/live")
	if afterRH["last_latency_ms"] != prevLat || afterRH["last_success_at"] != prevTS {
		t.Errorf("failure mutated last latency/success_at: before=(%v,%v) after=(%v,%v)",
			prevLat, prevTS, afterRH["last_latency_ms"], afterRH["last_success_at"])
	}
}

func TestStatsTerminalOutcomeTrackerIdempotent(t *testing.T) {
	st := newTranslationStats()
	client := statsClient{Key: "api", Type: "api", ID: "api"}

	// Duplicate ok() and ok() followed by giveUp() record exactly one terminal success.
	t1 := &segmentStatTracker{stats: st, client: client, source: "hello", count: 1, started: time.Now()}
	t1.fail("ch_primary", "m1", errors.New("http_503"))
	t1.ok("ch_backup", "m2")
	t1.ok("ch_backup", "m2")
	t1.giveUp("ch_backup", "m2", errors.New("late_err"))

	since := st.sinceStartSnapshot()
	if since.Segments != 1 || since.Successes != 1 || since.Failures != 0 {
		t.Fatalf("after duplicate ok/giveUp, since_start = %+v, want seg=1 succ=1 fail=0", since.TranslationWindow)
	}
	_, _, recent := st.liveSnapshot(time.Now(), nil)
	if len(recent) != 1 || !recent[0].Fallback || recent[0].FallbackFromRoute != "ch_primary" || recent[0].FallbackFromError != "http_503" {
		t.Fatalf("unexpected recent activity: %+v", recent)
	}

	// Duplicate giveUp() and giveUp() followed by ok() record exactly one terminal failure.
	st2 := newTranslationStats()
	t2 := &segmentStatTracker{stats: st2, client: client, source: "world", count: 1, started: time.Now()}
	t2.fail("ch_primary", "m1", errors.New("http_503"))
	t2.fail("ch_backup", "m2", errors.New("http_502"))
	t2.giveUp("ch_backup", "m2", errors.New("http_502"))
	t2.giveUp("ch_backup", "m2", errors.New("http_502"))
	t2.ok("ch_backup", "m2")

	since2 := st2.sinceStartSnapshot()
	if since2.Segments != 1 || since2.Successes != 0 || since2.Failures != 1 {
		t.Fatalf("after duplicate giveUp/ok, since_start = %+v, want seg=1 succ=0 fail=1", since2.TranslationWindow)
	}
	q := st2.query(time.Now(), "today", nil, nil)
	if len(q.Clients) != 1 || q.Clients[0].FailureCount != 1 || q.Clients[0].TotalSegments != 1 {
		t.Fatalf("client stats = %+v, want failure=1 total=1", q.Clients)
	}
	if rp := findRouteStat(&q.Clients[0], "ch_primary"); rp == nil || rp.FailureCount != 1 {
		t.Fatalf("ch_primary route = %+v, want failure=1", rp)
	}
	if rb := findRouteStat(&q.Clients[0], "ch_backup"); rb == nil || rb.FailureCount != 1 {
		t.Fatalf("ch_backup route = %+v, want failure=1", rb)
	}
}

func TestRouteHealthLastLatencyInjectedClock(t *testing.T) {
	now := time.Date(2026, 12, 27, 1, 0, 0, 0, time.UTC)
	br := newBreakerRegistry()
	br.now = func() time.Time { return now }

	br.recordSuccessLatency("ch_a", 123*time.Millisecond)
	h := br.snapshot("ch_a", true)
	if h.LastLatencyMs != 123 {
		t.Fatalf("LastLatencyMs = %d, want 123", h.LastLatencyMs)
	}
	wantTS := now.Format(time.RFC3339)
	if h.LastSuccessAt != wantTS {
		t.Fatalf("LastSuccessAt = %q, want %q", h.LastSuccessAt, wantTS)
	}

	// Transient and permanent failures must not overwrite last latency or last_success_at.
	now = now.Add(10 * time.Second)
	br.recordTransient("ch_a", "http_503", 0)
	h2 := br.snapshot("ch_a", true)
	if h2.LastLatencyMs != 123 || h2.LastSuccessAt != wantTS {
		t.Fatalf("after transient failure: %+v, want latency=123 ts=%s", h2, wantTS)
	}

	now = now.Add(10 * time.Second)
	br.recordPermanent("ch_a", "http_401")
	h3 := br.snapshot("ch_a", true)
	if h3.LastLatencyMs != 123 || h3.LastSuccessAt != wantTS {
		t.Fatalf("after permanent failure: %+v, want latency=123 ts=%s", h3, wantTS)
	}

	// Negative latency clamps to 0.
	now = now.Add(10 * time.Second)
	br.recordSuccessLatency("ch_a", -5*time.Millisecond)
	h4 := br.snapshot("ch_a", true)
	if h4.LastLatencyMs != 0 || h4.LastSuccessAt != now.Format(time.RFC3339) {
		t.Fatalf("after negative latency: %+v, want latency=0 ts=%s", h4, now.Format(time.RFC3339))
	}

	// recordSuccess (without latency) preserves previous last latency & timestamp.
	br.recordSuccessLatency("ch_a", 77*time.Millisecond)
	prevTS := br.snapshot("ch_a", true).LastSuccessAt
	now = now.Add(5 * time.Second)
	br.recordSuccess("ch_a")
	h5 := br.snapshot("ch_a", true)
	if h5.LastLatencyMs != 77 || h5.LastSuccessAt != prevTS {
		t.Fatalf("after recordSuccess without latency: %+v, want latency=77 ts=%s", h5, prevTS)
	}
}
