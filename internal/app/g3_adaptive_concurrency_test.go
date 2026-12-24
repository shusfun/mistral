package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestG3DefaultConcurrencyLimitIs8(t *testing.T) {
	a := fixtureApp(t)
	var inflight atomic.Int32
	var maxInflight atomic.Int32
	release := make(chan struct{})
	allEightIn := make(chan struct{})
	var entered atomic.Int32

	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := inflight.Add(1)
		for {
			prev := maxInflight.Load()
			if cur <= prev || maxInflight.CompareAndSwap(prev, cur) {
				break
			}
		}
		if entered.Add(1) == 8 {
			close(allEightIn)
		}
		<-release
		inflight.Add(-1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"译文"}}]}`))
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_g3_def",
		Label:    "G3 Default",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-g3-test",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_g3_def"}
	a.mu.Unlock()

	segs := make([]map[string]any, 10)
	longPad := strings.Repeat("segment ", 40) // > cloudBatchSingleLimit (300) so H3 keeps 10 concurrent cloud calls
	for i := range segs {
		segs[i] = map[string]any{
			"index":    i,
			"source":   longPad + "G3 default segment " + string(rune('A'+i)),
			"priority": 0,
		}
	}
	payload, _ := json.Marshal(map[string]any{
		"source_lang": "en-US",
		"target_lang": "zh-CN",
		"domain":      "https://g3.example",
		"routing":     "cloud-only",
		"segments":    segs,
	})

	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload))
		req.Host = "127.0.0.1:19820"
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		a.Handler().ServeHTTP(w, req)
		done <- w
	}()

	select {
	case <-allEightIn:
		// Wait briefly to verify segments 9 and 10 do NOT exceed limit 8.
		time.Sleep(150 * time.Millisecond)
		close(release)
	case <-time.After(1500 * time.Millisecond):
		close(release)
		<-done
		t.Fatalf("expected 8 concurrent in-flight requests by default, only saw maxInflight=%d", maxInflight.Load())
	}

	w := <-done
	if w.Code != 200 {
		t.Fatalf("stream translate failed: %d %s", w.Code, w.Body.String())
	}
	if got := maxInflight.Load(); got != 8 {
		t.Fatalf("expected maxInflight == 8 for 10 concurrent segments, got %d", got)
	}
}

func TestG3ConstantsLocked(t *testing.T) {
	if cloudChannelConcurrency != 8 {
		t.Fatalf("expected cloudChannelConcurrency=8, got %d", cloudChannelConcurrency)
	}
	if cloudChannelConcurrencyMin != 1 {
		t.Fatalf("expected cloudChannelConcurrencyMin=1, got %d", cloudChannelConcurrencyMin)
	}
	if cloudChannelConcurrencyMax != 16 {
		t.Fatalf("expected cloudChannelConcurrencyMax=16, got %d", cloudChannelConcurrencyMax)
	}
	if cloudChannelConcurrencyRaiseAfter != 20 {
		t.Fatalf("expected cloudChannelConcurrencyRaiseAfter=20, got %d", cloudChannelConcurrencyRaiseAfter)
	}
}

func TestG3BackoffErrorClassification(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"nil", nil, false},
		{"429_rate_limited", &protocolHTTPError{Code: "cloud_rate_limited", StatusCode: 429, Transient: true}, true},
		{"429_quota_exhausted", &protocolHTTPError{Code: "cloud_quota_exhausted", StatusCode: 429, Permanent: true}, false},
		{"503_overload", &protocolHTTPError{Code: "http_503", StatusCode: 503, Transient: true}, true},
		{"529_overload", &protocolHTTPError{Code: "http_529", StatusCode: 529, Transient: true}, true},
		{"503_upstream_forbidden", &protocolHTTPError{Code: "cloud_upstream_forbidden", StatusCode: 503, Permanent: true}, false},
		{"500_generic", &protocolHTTPError{Code: "http_500", StatusCode: 500, Transient: true}, false},
		{"502_generic", &protocolHTTPError{Code: "http_502", StatusCode: 502, Transient: true}, false},
		{"504_generic", &protocolHTTPError{Code: "http_504", StatusCode: 504, Transient: true}, false},
		{"sentinel_rate_limited", httpErrorString("cloud_rate_limited"), true},
		{"sentinel_503", httpErrorString("http_503"), true},
		{"sentinel_529", httpErrorString("http_529"), true},
		{"connection_failed", httpErrorString("cloud_connection_failed"), false},
		{"cancelled", httpErrorString("cancelled"), false},
	}
	for _, tc := range cases {
		if got := isAdaptiveBackoffError(tc.err); got != tc.want {
			t.Errorf("%s: isAdaptiveBackoffError() = %v, want %v", tc.name, got, tc.want)
		}
	}
}

type httpErrorString string

func (e httpErrorString) Error() string { return string(e) }

func TestG3BackoffAndRecoveryToCap16(t *testing.T) {
	a := fixtureApp(t)
	br := a.ensureBreakers()
	fakeNow := time.Date(2026, 12, 24, 10, 0, 0, 0, time.UTC)
	br.now = func() time.Time { return fakeNow }

	chID := "ch_g3_adapt"
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       chID,
		Label:    "Adapt",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  "https://api.example.com",
		APIKey:   "sk-adapt",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{chID}
	a.mu.Unlock()

	lim := a.ensureChannelLimiter(chID)
	if got, _ := lim.snapshot(); got != 8 {
		t.Fatalf("initial limit = %d, want 8", got)
	}

	// Simulate 429 entering cooldown -> halves 8 -> 4.
	br.recordTransientDetail(chID, "cloud_rate_limited", "", 0)
	if !lim.recordBackoff(br.cooldownUntil(chID)) {
		t.Fatal("expected backoff to reduce limit from 8 to 4")
	}
	if got, _ := lim.snapshot(); got != 4 {
		t.Fatalf("after first 429 limit = %d, want 4", got)
	}

	// Concurrent 429s within the same cooldown window must not crush limit below 4.
	if lim.recordBackoff(br.cooldownUntil(chID)) {
		t.Fatal("expected concurrent 429 during same cooldown window not to halve again")
	}
	if got, _ := lim.snapshot(); got != 4 {
		t.Fatalf("after concurrent 429 limit = %d, want 4", got)
	}

	// Successes during cooldown must NOT raise limit.
	for i := 0; i < cloudChannelConcurrencyRaiseAfter*2; i++ {
		if lim.recordSuccess() {
			t.Fatalf("limit must not recover during cooldown (iter %d)", i)
		}
	}
	if got, _ := lim.snapshot(); got != 4 {
		t.Fatalf("during cooldown limit = %d, want 4", got)
	}

	// Advance past cooldown; 19 successes are not enough, 20th raises 4 -> 5.
	fakeNow = fakeNow.Add(breakerInitialCooldown + time.Second)
	for i := 0; i < cloudChannelConcurrencyRaiseAfter-1; i++ {
		if lim.recordSuccess() {
			t.Fatalf("unexpected raise at success %d", i+1)
		}
	}
	if !lim.recordSuccess() {
		t.Fatal("expected raise at 20th consecutive success")
	}
	if got, _ := lim.snapshot(); got != 5 {
		t.Fatalf("after 20 successes limit = %d, want 5", got)
	}

	// Recover all the way to 16 and verify it caps at 16.
	for step := 6; step <= cloudChannelConcurrencyMax; step++ {
		for i := 0; i < cloudChannelConcurrencyRaiseAfter-1; i++ {
			lim.recordSuccess()
		}
		if !lim.recordSuccess() {
			t.Fatalf("expected raise to %d", step)
		}
		if got, _ := lim.snapshot(); got != step {
			t.Fatalf("limit = %d, want %d", got, step)
		}
	}
	for i := 0; i < cloudChannelConcurrencyRaiseAfter*2; i++ {
		if lim.recordSuccess() {
			t.Fatal("limit must stay capped at 16")
		}
	}
	if got, _ := lim.snapshot(); got != 16 {
		t.Fatalf("final limit = %d, want 16", got)
	}

	// Repeated backoffs after each cooldown halve down to floor 1 and never go below 1.
	expected := []int{8, 4, 2, 1}
	for _, want := range expected {
		fakeNow = fakeNow.Add(breakerMaxCooldown + time.Second)
		br.recordTransientDetail(chID, "http_503", "", 0)
		lim.recordBackoff(br.cooldownUntil(chID))
		if got, _ := lim.snapshot(); got != want {
			t.Fatalf("after backoff want limit %d, got %d", want, got)
		}
	}
	fakeNow = fakeNow.Add(breakerMaxCooldown + time.Second)
	br.recordTransientDetail(chID, "http_529", "", 0)
	if lim.recordBackoff(br.cooldownUntil(chID)) {
		t.Fatal("backoff at min limit 1 should report unchanged")
	}
	if got, _ := lim.snapshot(); got != 1 {
		t.Fatalf("limit must stay >= 1, got %d", got)
	}
}

func TestG3EndToEnd429AndHealthSnapshot(t *testing.T) {
	a := fixtureApp(t)
	var return429 atomic.Bool
	return429.Store(true)
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if return429.Load() {
			w.Header().Set("Retry-After", "60")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":{"message":"rate limit exceeded"}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"译文"}}]}`))
	}))
	defer cloudSrv.Close()

	chID := "ch_g3_429"
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       chID,
		Label:    "RateLimit",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-rl",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{chID}
	a.mu.Unlock()

	// Before any request, routeHealthSnapshot reports default concurrency 8 and waiting 0.
	h := a.routeHealthSnapshot()[chID]
	if h.ConcurrencyLimit != 8 || h.Waiting != 0 {
		t.Fatalf("initial health snapshot = %+v, want limit=8 waiting=0", h)
	}

	b, _ := json.Marshal(map[string]any{"text": "hello rate limit"})
	req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate", bytes.NewReader(b))
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.Handler().ServeHTTP(w, req)
	if w.Code != 503 {
		t.Fatalf("expected 503 on 429 translate, got %d %s", w.Code, w.Body.String())
	}

	h = a.routeHealthSnapshot()[chID]
	if h.ConcurrencyLimit != 4 {
		t.Fatalf("after 429 expected health concurrency_limit=4, got %+v", h)
	}
	if h.State != "cooldown" {
		t.Fatalf("after 429 expected cooldown state, got %+v", h)
	}
}

func TestG3DynamicDecreaseDoesNotInterruptOrLeak(t *testing.T) {
	lim := newCloudChannelLimiter()
	chID := "ch_g3_noleak"
	a := fixtureApp(t)
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       chID,
		Label:    "NoLeak",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  "https://api.example.com",
		APIKey:   "sk-nl",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{chID}
	a.channelLimiters = map[string]*cloudChannelLimiter{chID: lim}
	a.mu.Unlock()

	// Fill all 8 slots.
	holders := make([]*priorityWaiter, 8)
	for i := 0; i < 8; i++ {
		holders[i] = lim.sem.reserve(0)
		select {
		case <-holders[i].ready:
		default:
			t.Fatalf("slot %d should be immediately granted", i)
		}
	}

	// Queue 2 more requests -> waiting must be visible in health snapshot.
	w1 := lim.sem.reserve(1)
	w2 := lim.sem.reserve(1)
	h := a.routeHealthSnapshot()[chID]
	if h.ConcurrencyLimit != 8 || h.Waiting != 2 {
		t.Fatalf("health while queued = %+v, want limit=8 waiting=2", h)
	}

	// Drop limit 8 -> 4 while all 8 holders remain active.
	lim.recordBackoff(time.Now().UTC().Add(10 * time.Second))
	if got, active, waiting := lim.sem.snapshot(); got != 4 || active != 8 || waiting != 2 {
		t.Fatalf("after decrease got limit=%d active=%d waiting=%d, want 4/8/2", got, active, waiting)
	}

	// Releasing 4 holders drops active 8 -> 4 without waking waiters yet.
	for i := 0; i < 4; i++ {
		lim.sem.release()
	}
	select {
	case <-w1.ready:
		t.Fatal("waiter must not wake while active==4 at limit 4")
	default:
	}

	// Releasing the 5th holder drops active 4 -> 3 and wakes w1 (active=4, waiting=1).
	lim.sem.release()
	select {
	case <-w1.ready:
	default:
		t.Fatal("w1 should wake when active drops below new limit 4")
	}
	// Raising limit 4 -> 5 immediately wakes w2 without another release.
	lim.sem.setLimit(5)
	select {
	case <-w2.ready:
	default:
		t.Fatal("w2 should wake immediately when limit increases")
	}

	// Release remaining 3 original holders + 2 woken waiters.
	for i := 0; i < 5; i++ {
		lim.sem.release()
	}
	if _, active, waiting := lim.sem.snapshot(); active != 0 || waiting != 0 {
		t.Fatalf("semaphore leaked: active=%d waiting=%d, want 0/0", active, waiting)
	}

	// Verify all 5 slots are usable again without blocking.
	lim.sem.setLimit(5)
	recheck := make([]*priorityWaiter, 5)
	for i := range recheck {
		recheck[i] = lim.sem.reserve(0)
		select {
		case <-recheck[i].ready:
		default:
			t.Fatalf("slot %d not available after full drain", i)
		}
	}
	for range recheck {
		lim.sem.release()
	}
	if _, active, waiting := lim.sem.snapshot(); active != 0 || waiting != 0 {
		t.Fatalf("final semaphore state active=%d waiting=%d, want 0/0", active, waiting)
	}
}

func TestG3ResetOnKeyBaseURLChangeAndDelete(t *testing.T) {
	a := fixtureApp(t)
	chID := "ch_g3_reset"
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       chID,
		Label:    "Orig",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  "https://api.example.com",
		APIKey:   "sk-old",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{chID}
	a.mu.Unlock()

	saveChannel := func(payload map[string]any) *httptest.ResponseRecorder {
		b, _ := json.Marshal(map[string]any{"channel": payload})
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/channels/save", bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		a.Handler().ServeHTTP(w, req)
		return w
	}

	lim := a.ensureChannelLimiter(chID)
	lim.recordBackoff(time.Now().UTC().Add(30 * time.Second))
	if got, _ := lim.snapshot(); got != 4 {
		t.Fatalf("expected halved limit 4, got %d", got)
	}

	// Renaming alone must preserve the adapted limit.
	w := saveChannel(map[string]any{
		"id":       chID,
		"label":    "Renamed",
		"kind":     "llm",
		"protocol": "openai_chat",
		"base_url": "https://api.example.com",
		"model":    "gpt-test",
		"enabled":  true,
	})
	if w.Code != 200 {
		t.Fatalf("rename save failed: %d %s", w.Code, w.Body.String())
	}
	if got := a.routeHealthSnapshot()[chID].ConcurrencyLimit; got != 4 {
		t.Fatalf("rename must keep limit 4, got %d", got)
	}

	// Changing API key must reset limit back to 8.
	w = saveChannel(map[string]any{
		"id":       chID,
		"label":    "Renamed",
		"kind":     "llm",
		"protocol": "openai_chat",
		"base_url": "https://api.example.com",
		"api_key":  "sk-new",
		"model":    "gpt-test",
		"enabled":  true,
	})
	if w.Code != 200 {
		t.Fatalf("key change save failed: %d %s", w.Code, w.Body.String())
	}
	if got := a.routeHealthSnapshot()[chID].ConcurrencyLimit; got != 8 {
		t.Fatalf("key change must reset limit to 8, got %d", got)
	}

	// Backoff again, then change BaseURL -> must reset to 8.
	lim.recordBackoff(time.Now().UTC().Add(30 * time.Second))
	if got := a.routeHealthSnapshot()[chID].ConcurrencyLimit; got != 4 {
		t.Fatalf("expected halved limit 4, got %d", got)
	}
	w = saveChannel(map[string]any{
		"id":       chID,
		"label":    "Renamed",
		"kind":     "llm",
		"protocol": "openai_chat",
		"base_url": "https://api2.example.com",
		"model":    "gpt-test",
		"enabled":  true,
	})
	if w.Code != 200 {
		t.Fatalf("base_url change save failed: %d %s", w.Code, w.Body.String())
	}
	if got := a.routeHealthSnapshot()[chID].ConcurrencyLimit; got != 8 {
		t.Fatalf("base_url change must reset limit to 8, got %d", got)
	}

	// Backoff again, then delete channel -> limiter entry must be removed.
	lim.recordBackoff(time.Now().UTC().Add(30 * time.Second))
	delBody, _ := json.Marshal(map[string]any{"id": chID})
	delReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/channels/delete", bytes.NewReader(delBody))
	delReq.Header.Set("Authorization", "Bearer "+a.token())
	delReq.Header.Set("Content-Type", "application/json")
	delW := httptest.NewRecorder()
	a.Handler().ServeHTTP(delW, delReq)
	if delW.Code != 200 {
		t.Fatalf("delete failed: %d %s", delW.Code, delW.Body.String())
	}
	a.mu.Lock()
	_, exists := a.channelLimiters[chID]
	a.mu.Unlock()
	if exists {
		t.Fatal("deleted channel limiter must be removed from memory")
	}
	if got, _ := a.ensureChannelLimiter(chID).snapshot(); got != 8 {
		t.Fatalf("re-ensured limiter after delete must start at 8, got %d", got)
	}
}

func TestG3PriorityViewportBeforeBackground(t *testing.T) {
	lim := newCloudChannelLimiter()
	lim.sem.setLimit(1)

	holder := lim.sem.reserve(2)
	<-holder.ready

	bg1 := lim.sem.reserve(2)
	bg2 := lim.sem.reserve(2)
	vp := lim.sem.reserve(0)

	lim.sem.release()
	select {
	case <-vp.ready:
	default:
		t.Fatal("viewport segment (priority 0) must acquire slot before background segments")
	}
	select {
	case <-bg1.ready:
		t.Fatal("background segment bg1 must wait behind viewport segment")
	default:
	}

	lim.sem.release()
	select {
	case <-bg1.ready:
	default:
		t.Fatal("earlier background segment bg1 should acquire slot next")
	}
	lim.sem.release()
	select {
	case <-bg2.ready:
	default:
		t.Fatal("later background segment bg2 should acquire slot last")
	}
	lim.sem.release()
	if _, active, waiting := lim.sem.snapshot(); active != 0 || waiting != 0 {
		t.Fatalf("priority test leaked semaphore: active=%d waiting=%d", active, waiting)
	}
}

func TestG3LatencyComparison4Vs8(t *testing.T) {
	measure := func(limit int) (time.Duration, int32) {
		a := fixtureApp(t)
		var inflight, maxInflight atomic.Int32
		cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			cur := inflight.Add(1)
			for {
				prev := maxInflight.Load()
				if cur <= prev || maxInflight.CompareAndSwap(prev, cur) {
					break
				}
			}
			time.Sleep(2600 * time.Millisecond)
			inflight.Add(-1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"译文"}}]}`))
		}))
		defer cloudSrv.Close()

		chID := "ch_g3_bench"
		a.mu.Lock()
		a.config.Channels = []Channel{{
			ID:       chID,
			Label:    "Bench",
			Kind:     "llm",
			Protocol: "openai_chat",
			BaseURL:  cloudSrv.URL,
			APIKey:   "sk-bench",
			Model:    "gpt-test",
			Enabled:  true,
			Params:   defaultChannelParams(),
		}}
		a.config.RouteOrder = []string{chID}
		a.mu.Unlock()
		a.ensureChannelLimiter(chID).sem.setLimit(limit)

		segs := make([]map[string]any, 20)
		for i := range segs {
			segs[i] = map[string]any{
				"index":    i,
				"source":   "Latency benchmark segment " + string(rune('A'+i)),
				"priority": 0,
			}
		}
		payload, _ := json.Marshal(map[string]any{
			"source_lang": "en-US",
			"target_lang": "zh-CN",
			"domain":      "https://bench.example",
			"routing":     "cloud-only",
			"segments":    segs,
		})
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload))
		req.Host = "127.0.0.1:19820"
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		start := time.Now()
		a.Handler().ServeHTTP(w, req)
		elapsed := time.Since(start)
		if w.Code != 200 {
			t.Fatalf("limit=%d stream translate failed: %d %s", limit, w.Code, w.Body.String())
		}
		return elapsed, maxInflight.Load()
	}

	d4, max4 := measure(4)
	d8, max8 := measure(8)
	t.Logf("20 segments @ 2.6s delay: limit=4 -> %s (maxInflight=%d), limit=8 -> %s (maxInflight=%d), speedup=%.2fx",
		d4.Round(time.Millisecond), max4, d8.Round(time.Millisecond), max8, float64(d4)/float64(d8))
	if max4 != 4 {
		t.Fatalf("expected maxInflight=4 under limit 4, got %d", max4)
	}
	if max8 != 8 {
		t.Fatalf("expected maxInflight=8 under limit 8, got %d", max8)
	}
	if d8 >= d4 {
		t.Fatalf("expected limit 8 (%s) to be faster than limit 4 (%s)", d8, d4)
	}
}


