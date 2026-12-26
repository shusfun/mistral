package app

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/auth"
	"github.com/shusfun/mistral/internal/catalog"
)

type o2SSEFrame struct {
	Event string
	Data  string
	Raw   string
	At    time.Time
}

func o2ReadSSE(ctx context.Context, t *testing.T, url, token string) (<-chan o2SSEFrame, func()) {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, "GET", url+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	ch := make(chan o2SSEFrame, 64)
	go func() {
		defer resp.Body.Close()
		defer close(ch)
		sc := bufio.NewScanner(resp.Body)
		sc.Buffer(make([]byte, 64*1024), 1<<20)
		var event string
		var dataLines []string
		for sc.Scan() {
			line := sc.Text()
			if line == "" {
				if event != "" || len(dataLines) > 0 {
					data := strings.Join(dataLines, "\n")
					ch <- o2SSEFrame{Event: event, Data: data, At: time.Now()}
				}
				event = ""
				dataLines = nil
				continue
			}
			if strings.HasPrefix(line, ":") {
				continue
			}
			if strings.HasPrefix(line, "event:") {
				event = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
			}
		}
	}()
	return ch, func() { _ = resp.Body.Close() }
}

func o2SetupCloudChannel(t *testing.T, a *App, baseURL, model string) string {
	t.Helper()
	body, _ := json.Marshal(map[string]any{
		"channel": map[string]any{
			"label":    "O2 Fake Cloud",
			"kind":     "llm",
			"protocol": "openai_chat",
			"base_url": baseURL,
			"api_key":  "sk-loopback-o2",
			"model":    model,
			"enabled":  true,
		},
	})
	w := request(t, a, "POST", "/api/v1/channels/save", string(body), true)
	if w.Code != 200 {
		t.Fatalf("save channel failed: %d %s", w.Code, w.Body.String())
	}
	var saved struct {
		Channel struct {
			ID string `json:"id"`
		} `json:"channel"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &saved); err != nil || saved.Channel.ID == "" {
		t.Fatalf("invalid saved channel: %v %s", err, w.Body.String())
	}
	orderBody, _ := json.Marshal(map[string]any{"route_order": []string{saved.Channel.ID, "local"}})
	wo := request(t, a, "POST", "/api/v1/channels/order", string(orderBody), true)
	if wo.Code != 200 {
		t.Fatalf("set route_order failed: %d %s", wo.Code, wo.Body.String())
	}
	return saved.Channel.ID
}

func o2FakeOpenAIServer(t *testing.T, handler func(w http.ResponseWriter, r *http.Request, body []byte)) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if strings.Contains(r.URL.Path, "/models") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"fake-o2","object":"model"}]}`))
			return
		}
		handler(w, r, b)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func o2WriteOpenAIResp(w http.ResponseWriter, text string) {
	w.Header().Set("Content-Type", "application/json")
	resp := map[string]any{
		"id":      "chatcmpl-o2",
		"object":  "chat.completion",
		"model":   "fake-o2",
		"choices": []map[string]any{{"index": 0, "message": map[string]any{"role": "assistant", "content": text}, "finish_reason": "stop"}},
		"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
	}
	_ = json.NewEncoder(w).Encode(resp)
}

func TestO2IdleZeroFramesAndZeroMarshal(t *testing.T) {
	a := fixtureApp(t)
	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	// Ensure /api/v1/overview/live exists and returns valid initial payload.
	w := request(t, a, "GET", "/api/v1/overview/live", "", true)
	if w.Code != 200 {
		t.Fatalf("expected 200 from /api/v1/overview/live, got %d %s", w.Code, w.Body.String())
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3500*time.Millisecond)
	defer cancel()
	ch, closeFn := o2ReadSSE(ctx, t, srv.URL, a.token())
	defer closeFn()

	var initStatus, initLive bool
	initDeadline := time.After(800 * time.Millisecond)
	for !(initStatus && initLive) {
		select {
		case f, ok := <-ch:
			if !ok {
				t.Fatalf("SSE closed early: initStatus=%v initLive=%v", initStatus, initLive)
			}
			if f.Event == "status" {
				initStatus = true
			} else if f.Event == "live" {
				initLive = true
			}
		case <-initDeadline:
			t.Fatalf("expected initial status and live SSE frames, got status=%v live=%v", initStatus, initLive)
		}
	}

	hub := a.ensureSSEHub()
	statusMarshalsBefore := hub.statusMarshalCount.Load()
	liveMarshalsBefore := hub.liveMarshalCount.Load()

	extraStatus := 0
	extraLive := 0
	idleTimer := time.NewTimer(3 * time.Second)
	defer idleTimer.Stop()
loop:
	for {
		select {
		case f, ok := <-ch:
			if !ok {
				break loop
			}
			if f.Event == "status" {
				extraStatus++
			} else if f.Event == "live" {
				extraLive++
			}
		case <-idleTimer.C:
			break loop
		}
	}
	if extraStatus != 0 || extraLive != 0 {
		t.Fatalf("expected 0 idle frames in 3s, got status=%d live=%d", extraStatus, extraLive)
	}
	if d := hub.statusMarshalCount.Load() - statusMarshalsBefore; d != 0 {
		t.Fatalf("expected 0 idle status json.Marshal calls, got %d", d)
	}
	if d := hub.liveMarshalCount.Load() - liveMarshalsBefore; d != 0 {
		t.Fatalf("expected 0 idle live json.Marshal calls, got %d", d)
	}
}

func TestO2CloudPriority20SegmentsLiveSnapshot(t *testing.T) {
	a := fixtureApp(t)
	var seq atomic.Int64
	fake := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		n := seq.Add(1)
		o2WriteOpenAIResp(w, fmt.Sprintf("假译文 %d", n))
	})
	chID := o2SetupCloudChannel(t, a, fake.URL+"/v1", "fake-o2")

	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ch, closeFn := o2ReadSSE(ctx, t, srv.URL, a.token())
	defer closeFn()

	// Drain initial live frame.
	var initialStatsVer uint64
	gotInit := false
	deadline := time.After(800 * time.Millisecond)
	for !gotInit {
		select {
		case f, ok := <-ch:
			if !ok {
				t.Fatal("SSE closed before initial live frame")
			}
			if f.Event == "live" {
				var snap map[string]any
				if err := json.Unmarshal([]byte(f.Data), &snap); err != nil {
					t.Fatal(err)
				}
				if v, ok := snap["stats_version"].(float64); ok {
					initialStatsVer = uint64(v)
				}
				gotInit = true
			}
		case <-deadline:
			t.Fatal("missing initial SSE live frame")
		}
	}

	burstStart := time.Now()
	for i := 0; i < 20; i++ {
		body, _ := json.Marshal(map[string]any{
			"text":        fmt.Sprintf("O2 secret source sentence #%d for live verification", i),
			"source_lang": "en",
			"target_lang": "zh-CN",
		})
		req, _ := http.NewRequest("POST", srv.URL+"/api/v1/translate", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Fatalf("segment %d failed: %d", i, resp.StatusCode)
		}
	}

	// Collect live frames over ~1.4s to allow trailing edge.
	liveFrames := 0
	var framesInFirstSec int
	var lastSnap map[string]any
	collect := time.NewTimer(1400 * time.Millisecond)
	defer collect.Stop()
collectLoop:
	for {
		select {
		case f, ok := <-ch:
			if !ok {
				break collectLoop
			}
			if f.Event == "live" {
				liveFrames++
				if f.At.Sub(burstStart) <= time.Second {
					framesInFirstSec++
				}
				var snap map[string]any
				if err := json.Unmarshal([]byte(f.Data), &snap); err != nil {
					t.Fatal(err)
				}
				lastSnap = snap
				if strings.Contains(f.Data, "O2 secret source sentence") || strings.Contains(f.Data, "假译文") {
					t.Fatalf("live frame leaked source or translation text: %s", f.Data)
				}
			}
		case <-collect.C:
			break collectLoop
		}
	}

	if liveFrames == 0 || lastSnap == nil {
		t.Fatalf("expected live SSE frames during 20 translations, got %d", liveFrames)
	}
	if framesInFirstSec > 2 {
		t.Fatalf("expected <=2 live frames in 1s, got %d", framesInFirstSec)
	}
	sv, _ := lastSnap["stats_version"].(float64)
	if uint64(sv) <= initialStatsVer {
		t.Fatalf("expected stats_version > %d, got %v", initialStatsVer, sv)
	}
	win, _ := lastSnap["window_1m"].(map[string]any)
	if segs, _ := win["segments"].(float64); int(segs) != 20 {
		t.Fatalf("expected window_1m.segments == 20, got %v (snap=%v)", win["segments"], lastSnap)
	}
	recent, _ := lastSnap["recent_segments"].([]any)
	if len(recent) != 20 {
		t.Fatalf("expected recent_segments len == 20, got %d", len(recent))
	}
	first, _ := recent[0].(map[string]any)
	if first["route_id"] != chID || first["source_kind"] != "cloud" {
		t.Fatalf("unexpected newest recent_segment: %+v", first)
	}
	// Ensure newest-first timestamps are non-increasing.
	for i := 1; i < len(recent); i++ {
		prevTS, _ := time.Parse(time.RFC3339Nano, recent[i-1].(map[string]any)["ts"].(string))
		curTS, _ := time.Parse(time.RFC3339Nano, recent[i].(map[string]any)["ts"].(string))
		if prevTS.Before(curTS) {
			t.Fatalf("recent_segments not newest-first at index %d: %v < %v", i, prevTS, curTS)
		}
	}
}

func TestO2TwoSSEConnectionsShareSameFrame(t *testing.T) {
	a := fixtureApp(t)
	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	ch1, close1 := o2ReadSSE(ctx, t, srv.URL, a.token())
	defer close1()
	ch2, close2 := o2ReadSSE(ctx, t, srv.URL, a.token())
	defer close2()

	waitInit := func(ch <-chan o2SSEFrame) {
		gotS, gotL := false, false
		dl := time.After(800 * time.Millisecond)
		for !(gotS && gotL) {
			select {
			case f, ok := <-ch:
				if !ok {
					t.Fatal("SSE closed during init")
				}
				if f.Event == "status" {
					gotS = true
				} else if f.Event == "live" {
					gotL = true
				}
			case <-dl:
				t.Fatalf("timeout waiting for initial frames: status=%v live=%v", gotS, gotL)
			}
		}
	}
	waitInit(ch1)
	waitInit(ch2)

	hub := a.ensureSSEHub()
	statusMarshalsBefore := hub.statusMarshalCount.Load()

	// Trigger a single status change.
	a.mu.Lock()
	a.operations = []Operation{{ID: "op-o2-share", Kind: "download", State: "running", Step: "step1", UpdatedAt: time.Now().UTC()}}
	a.mu.Unlock()
	a.changeOp("op-o2-share", func(o *Operation) { o.Step = "step2" })

	readStatus := func(ch <-chan o2SSEFrame) string {
		dl := time.After(800 * time.Millisecond)
		for {
			select {
			case f, ok := <-ch:
				if !ok {
					t.Fatal("SSE closed waiting for status update")
				}
				if f.Event == "status" && strings.Contains(f.Data, "step2") {
					return f.Data
				}
			case <-dl:
				t.Fatal("timeout waiting for step2 status frame")
			}
		}
	}
	s1 := readStatus(ch1)
	s2 := readStatus(ch2)
	if s1 != s2 {
		t.Fatalf("two SSE connections received different status payloads")
	}
	if d := hub.statusMarshalCount.Load() - statusMarshalsBefore; d != 1 {
		t.Fatalf("expected exactly 1 status json.Marshal for 2 connections on 1 change, got %d", d)
	}
}

func TestO2Cloud429ImmediateCooldownAndAutoRecover(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	var return429 atomic.Bool
	return429.Store(true)
	fake := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		if return429.Load() {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(429)
			_, _ = w.Write([]byte(`{"error":{"message":"rate limited","type":"rate_limit_error"}}`))
			return
		}
		o2WriteOpenAIResp(w, "恢复译文")
	})
	chID := o2SetupCloudChannel(t, a, fake.URL+"/v1", "fake-o2")

	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	ch, closeFn := o2ReadSSE(ctx, t, srv.URL, a.token())
	defer closeFn()

	// Drain initial live.
	dl := time.After(800 * time.Millisecond)
	for {
		select {
		case f, ok := <-ch:
			if !ok {
				t.Fatal("SSE closed before init")
			}
			if f.Event == "live" {
				goto ready
			}
		case <-dl:
			t.Fatal("missing initial live frame")
		}
	}
ready:

	start := time.Now()
	body, _ := json.Marshal(map[string]any{"text": "trigger 429 cooldown", "source_lang": "en", "target_lang": "zh-CN"})
	w := request(t, a, "POST", "/api/v1/translate", string(body), true)
	if w.Code != 503 {
		t.Fatalf("expected 503 on 429, got %d %s", w.Code, w.Body.String())
	}

	// Must arrive fast (<500ms), without waiting for a 1s ticker!
	var sawCooldown bool
	coolDL := time.After(600 * time.Millisecond)
	for !sawCooldown {
		select {
		case f, ok := <-ch:
			if !ok {
				t.Fatal("SSE closed waiting for cooldown")
			}
			if f.Event != "live" {
				continue
			}
			var snap struct {
				RouteHealth map[string]RouteHealth `json:"route_health"`
			}
			if err := json.Unmarshal([]byte(f.Data), &snap); err != nil {
				t.Fatal(err)
			}
			rh := snap.RouteHealth[chID]
			if rh.State == "cooldown" {
				if rh.LimitCooldownUntil == "" {
					t.Fatalf("expected limit_cooldown_until set on cooldown, got %+v", rh)
				}
				if elapsed := f.At.Sub(start); elapsed > 500*time.Millisecond {
					t.Fatalf("cooldown live frame took too long (%v)", elapsed)
				}
				sawCooldown = true
			}
		case <-coolDL:
			t.Fatal("timed out waiting for immediate cooldown live frame")
		}
	}

	// Wait for Retry-After=1s cooldown to expire; a recovery (half_open) live frame must push automatically.
	recDL := time.After(2200 * time.Millisecond)
	sawRecover := false
	for !sawRecover {
		select {
		case f, ok := <-ch:
			if !ok {
				t.Fatal("SSE closed waiting for cooldown expiry")
			}
			if f.Event != "live" {
				continue
			}
			var snap struct {
				RouteHealth map[string]RouteHealth `json:"route_health"`
			}
			if err := json.Unmarshal([]byte(f.Data), &snap); err != nil {
				t.Fatal(err)
			}
			rh := snap.RouteHealth[chID]
			if rh.State == "half_open" || rh.State == "ok" {
				sawRecover = true
			}
		case <-recDL:
			t.Fatal("timed out waiting for automatic cooldown-expiry live frame")
		}
	}
}

func TestO2PrimaryRouteMatchesMinCacheTier(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	fake := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		o2WriteOpenAIResp(w, "译文")
	})

	// 1. Neither cloud nor local available -> kind="none", id=""
	w := request(t, a, "GET", "/api/v1/overview/live", "", true)
	if w.Code != 200 {
		t.Fatalf("expected 200, got %d %s", w.Code, w.Body.String())
	}
	var live LiveSnapshot
	if err := json.Unmarshal(w.Body.Bytes(), &live); err != nil {
		t.Fatal(err)
	}
	if live.PrimaryRoute.Kind != "none" || live.PrimaryRoute.ID != "" || live.PrimaryRoute.MinCacheTier != "" {
		t.Fatalf("expected none primary_route, got %+v", live.PrimaryRoute)
	}
	if got := a.minCacheTierForRouting(""); got != live.PrimaryRoute.MinCacheTier {
		t.Fatalf("minCacheTier mismatch: %q vs %q", got, live.PrimaryRoute.MinCacheTier)
	}

	// 2. Cloud first and available -> kind="cloud", min_cache_tier="cloud"
	chID := o2SetupCloudChannel(t, a, fake.URL+"/v1", "fake-o2")
	live = a.buildLiveSnapshot(time.Now().UTC())
	if live.PrimaryRoute.Kind != "cloud" || live.PrimaryRoute.ID != chID || live.PrimaryRoute.MinCacheTier != "cloud" {
		t.Fatalf("expected cloud primary_route %s, got %+v", chID, live.PrimaryRoute)
	}
	if got := a.minCacheTierForRouting(""); got != live.PrimaryRoute.MinCacheTier {
		t.Fatalf("minCacheTier mismatch: %q vs %q", got, live.PrimaryRoute.MinCacheTier)
	}

	// 3. Add installed engine+model so local is available, then break cloud -> kind="local"
	a.mu.Lock()
	a.installed = []Installed{
		{Asset: catalog.Asset{Kind: "engine", ID: "eng", Version: "1", Backend: "cpu"}, Path: "engine.exe"},
		{Asset: catalog.Asset{Kind: "model", ID: "m1", Version: "1", SHA256: "abc"}, Path: "m1.gguf"},
	}
	a.config.Engine = "engine.exe"
	a.config.Model = "m1"
	a.config.ModelVersion = "1"
	a.mu.Unlock()
	a.ensureBreakers().recordPermanent(chID, "cloud_auth_rejected")
	live = a.buildLiveSnapshot(time.Now().UTC())
	if live.PrimaryRoute.Kind != "local" || live.PrimaryRoute.ID != "local" || live.PrimaryRoute.MinCacheTier != "" {
		t.Fatalf("expected local primary_route after cloud breaker failed, got %+v", live.PrimaryRoute)
	}
	if got := a.minCacheTierForRouting(""); got != live.PrimaryRoute.MinCacheTier {
		t.Fatalf("minCacheTier mismatch: %q vs %q", got, live.PrimaryRoute.MinCacheTier)
	}

	// 4. Local first -> kind="local"
	a.ensureBreakers().reset(chID)
	a.mu.Lock()
	a.config.RouteOrder = []string{"local", chID}
	a.mu.Unlock()
	live = a.buildLiveSnapshot(time.Now().UTC())
	if live.PrimaryRoute.Kind != "local" || live.PrimaryRoute.ID != "local" || live.PrimaryRoute.MinCacheTier != "" {
		t.Fatalf("expected local primary_route when local ordered first, got %+v", live.PrimaryRoute)
	}
	if got := a.minCacheTierForRouting(""); got != live.PrimaryRoute.MinCacheTier {
		t.Fatalf("minCacheTier mismatch: %q vs %q", got, live.PrimaryRoute.MinCacheTier)
	}

	// Verify /api/v1/status also carries primary_route.
	ws := request(t, a, "GET", "/api/v1/status", "", true)
	var stResp struct {
		PrimaryRoute PrimaryRoute `json:"primary_route"`
	}
	if err := json.Unmarshal(ws.Body.Bytes(), &stResp); err != nil {
		t.Fatal(err)
	}
	if stResp.PrimaryRoute != live.PrimaryRoute {
		t.Fatalf("/api/v1/status primary_route %+v != live %+v", stResp.PrimaryRoute, live.PrimaryRoute)
	}
}

func TestO2RouteHealthActiveAndWaiting(t *testing.T) {
	a := fixtureApp(t)
	entered := make(chan struct{}, 3)
	release := make(chan struct{})
	fake := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		entered <- struct{}{}
		<-release
		o2WriteOpenAIResp(w, "阻塞译文")
	})
	chID := o2SetupCloudChannel(t, a, fake.URL+"/v1", "fake-o2")

	// Set limiter cap to 1.
	lim := a.ensureChannelLimiter(chID)
	lim.mu.Lock()
	lim.limit = 1
	lim.sem.setLimit(1)
	lim.mu.Unlock()

	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			body, _ := json.Marshal(map[string]any{"text": fmt.Sprintf("blocking segment #%d", idx), "source_lang": "en", "target_lang": "zh-CN"})
			req, _ := http.NewRequest("POST", srv.URL+"/api/v1/translate", bytes.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+a.token())
			req.Header.Set("Content-Type", "application/json")
			resp, err := srv.Client().Do(req)
			if err == nil {
				_, _ = io.ReadAll(resp.Body)
				_ = resp.Body.Close()
			}
		}(i)
	}

	<-entered
	deadline := time.Now().Add(2 * time.Second)
	var observed RouteHealth
	ok := false
	for time.Now().Before(deadline) {
		h := a.routeHealthSnapshot()
		observed = h[chID]
		if observed.ConcurrencyLimit == 1 && observed.Active == 1 && observed.Waiting >= 1 {
			ok = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	close(release)
	wg.Wait()
	if !ok {
		t.Fatalf("expected active=1 waiting>=1 limit=1 for %s, got %+v", chID, observed)
	}
	// Also verify local route exposes concurrency_limit.
	lh := a.routeHealthSnapshot()["local"]
	if lh.ConcurrencyLimit < 1 {
		t.Fatalf("expected local route concurrency_limit >= 1, got %+v", lh)
	}
}

func TestO2StatusCacheAndInvalidation(t *testing.T) {
	a := fixtureApp(t)
	_ = a.ensureTranslationStore()

	// Seed a .part temp file.
	dlDir := filepath.Join(a.dataDir, "downloads")
	if err := os.MkdirAll(dlDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dlDir, "stale.part"), []byte("123456"), 0600); err != nil {
		t.Fatal(err)
	}

	a.tempScanCount.Store(0)
	a.storeStatusCount.Store(0)

	var firstTempBytes int64
	for i := 0; i < 10; i++ {
		w := request(t, a, "GET", "/api/v1/status", "", true)
		if w.Code != 200 {
			t.Fatalf("status call %d failed: %d", i, w.Code)
		}
		var out struct {
			TempStorage TempStorageSummary `json:"temp_storage"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			firstTempBytes = out.TempStorage.PartialBytes
		}
	}
	if firstTempBytes != 6 {
		t.Fatalf("expected initial partial_bytes=6, got %d", firstTempBytes)
	}
	if got := a.tempScanCount.Load(); got != 1 {
		t.Fatalf("expected scanTempStorage called 1 time over 10 /status calls, got %d", got)
	}
	if got := a.storeStatusCount.Load(); got != 1 {
		t.Fatalf("expected st.Status() called 1 time over 10 /status calls, got %d", got)
	}

	// Cleanup temp storage -> next /api/v1/status must return fresh value (0 bytes).
	wc := request(t, a, "POST", "/api/v1/storage/cleanup", `{"include_partials":true}`, true)
	if wc.Code != 200 {
		t.Fatalf("storage cleanup failed: %d %s", wc.Code, wc.Body.String())
	}
	w2 := request(t, a, "GET", "/api/v1/status", "", true)
	var out2 struct {
		TempStorage TempStorageSummary `json:"temp_storage"`
	}
	if err := json.Unmarshal(w2.Body.Bytes(), &out2); err != nil {
		t.Fatal(err)
	}
	if out2.TempStorage.PartialBytes != 0 {
		t.Fatalf("expected partial_bytes=0 after cleanup, got %d", out2.TempStorage.PartialBytes)
	}
}

func TestO2BoundedMemory300Segments(t *testing.T) {
	a := fixtureApp(t)
	st := a.ensureStats()
	now := time.Now()
	client := statsClient{Key: "manager", Type: "manager", ID: "manager"}
	for i := 0; i < 300; i++ {
		st.recordSuccess(now, client, "ch_1", "gpt-test", "hello world", int64(50+i), false)
	}
	live := a.buildLiveSnapshot(now)
	if len(live.RecentSegments) != 30 {
		t.Fatalf("expected recent_segments bounded to 30, got %d", len(live.RecentSegments))
	}
	if live.Window1m.Segments != 300 {
		t.Fatalf("expected window_1m.segments == 300, got %d", live.Window1m.Segments)
	}
	if len(st.windowBuckets) != 60 {
		t.Fatalf("expected fixed 60 buckets in window_1m, got %d", len(st.windowBuckets))
	}
}

func TestO2OverviewLiveAuth(t *testing.T) {
	a := fixtureApp(t)
	// Unauthenticated -> 401
	w := request(t, a, "GET", "/api/v1/overview/live", "", false)
	if w.Code != 401 {
		t.Fatalf("expected 401 without token, got %d", w.Code)
	}
	// Non-admin client grant -> 403 insufficient_scope (ADR 0026)
	if _, err := a.authStore.ImportLegacy([]auth.LegacyGrant{{
		ID:         "g1",
		ClientType: auth.ClientTypeT3PowerTools,
		ClientID:   "client-12345678",
		Token:      "tok-client-only",
		CreatedAt:  time.Now().UTC(),
	}}); err != nil {
		t.Fatal(err)
	}
	w2 := doReq(a.Handler(), "GET", "http://127.0.0.1:19820/api/v1/overview/live", "", map[string]string{
		"Authorization": "Bearer tok-client-only",
	})
	if w2.Code != 403 || !strings.Contains(w2.Body.String(), "insufficient_scope") {
		t.Fatalf("expected 403 insufficient_scope for non-admin client token, got %d %s", w2.Code, w2.Body.String())
	}
}
