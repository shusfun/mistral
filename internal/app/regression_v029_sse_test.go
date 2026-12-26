package app

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/auth"
	"github.com/shusfun/mistral/internal/catalog"
	"github.com/shusfun/mistral/internal/store"
)

// nonFlushingWriter intentionally does NOT implement http.Flusher.
type nonFlushingWriter struct {
	header http.Header
	code   int
	buf    bytes.Buffer
}

func newNonFlushingWriter() *nonFlushingWriter {
	return &nonFlushingWriter{header: make(http.Header)}
}

func (w *nonFlushingWriter) Header() http.Header         { return w.header }
func (w *nonFlushingWriter) WriteHeader(statusCode int)  { w.code = statusCode }
func (w *nonFlushingWriter) Write(p []byte) (int, error) { return w.buf.Write(p) }

func TestRegressionV029EventsRejectsInProcessAndNonFlusher(t *testing.T) {
	a := fixtureApp(t)

	// 1. DesktopHandler() in-process request to /api/v1/events must immediately return 501 streaming_unsupported.
	req := httptest.NewRequest("GET", "http://"+a.Address()+"/api/v1/events", nil)
	ctx, cancel := context.WithTimeout(req.Context(), 500*time.Millisecond)
	defer cancel()
	req = req.WithContext(ctx)
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		a.DesktopHandler().ServeHTTP(w, req)
	}()
	select {
	case <-done:
	case <-time.After(800 * time.Millisecond):
		t.Fatal("DesktopHandler /api/v1/events hung instead of returning 501")
	}
	if w.Code != http.StatusNotImplemented {
		t.Fatalf("expected HTTP 501 for DesktopHandler /api/v1/events, got %d body=%s", w.Code, w.Body.String())
	}
	var errResp struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &errResp); err != nil || errResp.Error.Code != "streaming_unsupported" {
		t.Fatalf("expected streaming_unsupported error, got %q (err=%v)", w.Body.String(), err)
	}

	// 2. Non-Flusher ResponseWriter must NOT be wrapped into a fake http.Flusher.
	nf := newNonFlushingWriter()
	req2 := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/events", nil)
	req2.Header.Set("Authorization", "Bearer "+a.token())
	a.Handler().ServeHTTP(nf, req2)
	if nf.code != http.StatusNotImplemented {
		t.Fatalf("expected HTTP 501 for non-flushing writer, got %d body=%s", nf.code, nf.buf.String())
	}
}

func TestRegressionV029BreakerOnChangeBoundFromNew(t *testing.T) {
	a := fixtureApp(t)
	br := a.ensureBreakers()

	sub, unsub := a.subscribeEvents()
	defer unsub()

	// Permanent failure (401/403) must immediately trigger urgent notification.
	br.recordPermanent("ch_test_perm", "auth_failed")
	select {
	case <-sub:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("breaker recordPermanent did not notify event subscribers (onChange is nil)")
	}

	// Transient failure (500/timeout) must immediately trigger notification.
	br.recordTransient("ch_test_trans", "upstream_500", 10*time.Millisecond)
	select {
	case <-sub:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("breaker recordTransient did not notify event subscribers")
	}

	// Half-open probe admit and release must notify.
	time.Sleep(25 * time.Millisecond)
	ok, isProbe := br.allow("ch_test_trans")
	if !ok || !isProbe {
		t.Fatalf("expected half-open probe admission, got ok=%v isProbe=%v", ok, isProbe)
	}
	select {
	case <-sub:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("breaker half-open probe allow did not notify event subscribers")
	}

	br.releaseProbe("ch_test_trans")
	select {
	case <-sub:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("breaker releaseProbe did not notify event subscribers")
	}

	// Recovery must notify.
	br.recordSuccess("ch_test_perm")
	select {
	case <-sub:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("breaker recordSuccess did not notify event subscribers")
	}
}

func TestRegressionV029RecordClientSeenMarksStatusDirty(t *testing.T) {
	a := fixtureApp(t)
	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	// Pre-authorize a grant so status includes it.
	if _, err := a.authStore.ImportLegacy([]auth.LegacyGrant{{
		ID:         "g1",
		ClientType: auth.ClientTypeT3PowerTools,
		ClientID:   "t3-client-01",
		Token:      "tok-client-01",
		Label:      "T3 PowerTools",
		Version:    "1.0.0",
		CreatedAt:  time.Now().UTC(),
	}}); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	ch, closeFn := o2ReadSSE(ctx, t, srv.URL, a.token())
	defer closeFn()

	// Drain initial status frame.
	gotInit := false
	deadline := time.After(600 * time.Millisecond)
	for !gotInit {
		select {
		case f := <-ch:
			if f.Event == "status" {
				gotInit = true
			}
		case <-deadline:
			t.Fatal("missing initial status frame")
		}
	}

	// First seen must push status update.
	a.recordClientSeen("g1", "1.0.0")
	deadline = time.After(500 * time.Millisecond)
	gotConnected := false
	for !gotConnected {
		select {
		case f, ok := <-ch:
			if !ok {
				t.Fatal("SSE closed waiting for first recordClientSeen status push")
			}
			if f.Event == "status" {
				if !bytes.Contains([]byte(f.Data), []byte(`"connected_recent":true`)) {
					t.Fatalf("expected connected_recent:true in status frame, got %s", f.Data)
				}
				gotConnected = true
			}
		case <-deadline:
			t.Fatal("expected status push on first recordClientSeen")
		}
	}

	// Version change must push status update.
	a.recordClientSeen("g1", "1.1.0")
	deadline = time.After(500 * time.Millisecond)
	gotVer := false
	for !gotVer {
		select {
		case f, ok := <-ch:
			if !ok {
				t.Fatal("SSE closed waiting for reported_version change status push")
			}
			if f.Event == "status" && bytes.Contains([]byte(f.Data), []byte(`"1.1.0"`)) {
				gotVer = true
			}
		case <-deadline:
			t.Fatal("expected status push on reported_version change")
		}
	}
}

func TestRegressionV029WriteEndpointsNotifyAndStatusFields(t *testing.T) {
	a := fixtureApp(t)
	// Add a second model & engine so rollback/select/delete work.
	m2 := filepath.Join(a.dataDir, "model-v2.gguf")
	if err := os.WriteFile(m2, []byte("m2"), 0600); err != nil {
		t.Fatal(err)
	}
	e2 := filepath.Join(a.dataDir, "engine-v2")
	if err := os.WriteFile(e2, []byte("e2"), 0700); err != nil {
		t.Fatal(err)
	}
	a.mu.Lock()
	a.installed = append(a.installed,
		Installed{Asset: catalog.Asset{Kind: "model", ID: "fixture.gguf", Version: "rev2", SHA256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}, Path: m2},
		Installed{Asset: catalog.Asset{Kind: "engine", ID: "eng", Version: "v2", Backend: "cpu"}, Path: e2},
	)
	a.config.PreviousModel = "fixture.gguf"
	a.config.PreviousModelVersion = "rev2"
	a.config.PreviousEngine = e2
	a.mu.Unlock()

	sub, unsub := a.subscribeEvents()
	defer unsub()
	drain := func() {
		for {
			select {
			case <-sub:
			default:
				return
			}
		}
	}
	expectNotify := func(name string) {
		t.Helper()
		select {
		case <-sub:
		case <-time.After(200 * time.Millisecond):
			t.Fatalf("expected notifyEventSubscribers from %s", name)
		}
	}

	// 1. POST /api/v1/settings
	drain()
	if w := request(t, a, "POST", "/api/v1/settings", `{"theme":"dark"}`, true); w.Code != 200 {
		t.Fatalf("settings failed: %d %s", w.Code, w.Body.String())
	}
	expectNotify("POST /api/v1/settings")

	// 2. POST /api/v1/models/rollback
	drain()
	if w := request(t, a, "POST", "/api/v1/models/rollback", `{}`, true); w.Code != 200 {
		t.Fatalf("models/rollback failed: %d %s", w.Code, w.Body.String())
	}
	expectNotify("POST /api/v1/models/rollback")

	// 3. POST /api/v1/runtime/select
	drain()
	if w := request(t, a, "POST", "/api/v1/runtime/select", `{"id":"eng","version":"v2","backend":"cpu"}`, true); w.Code != 200 {
		t.Fatalf("runtime/select failed: %d %s", w.Code, w.Body.String())
	}
	expectNotify("POST /api/v1/runtime/select")

	// 4. POST /api/v1/runtime/rollback
	drain()
	if w := request(t, a, "POST", "/api/v1/runtime/rollback", `{}`, true); w.Code != 200 {
		t.Fatalf("runtime/rollback failed: %d %s", w.Code, w.Body.String())
	}
	expectNotify("POST /api/v1/runtime/rollback")

	// 5. POST /api/v1/models/delete
	drain()
	if w := request(t, a, "POST", "/api/v1/models/delete", `{"id":"fixture.gguf","version":"rev"}`, true); w.Code != 200 {
		t.Fatalf("models/delete failed: %d %s", w.Code, w.Body.String())
	}
	expectNotify("POST /api/v1/models/delete")

	// 6. POST /api/v1/ocr/delete
	drain()
	if w := request(t, a, "POST", "/api/v1/ocr/delete", `{}`, true); w.Code != 200 {
		t.Fatalf("ocr/delete failed: %d %s", w.Code, w.Body.String())
	}
	expectNotify("POST /api/v1/ocr/delete")

	// Verify SSE status payload includes required fields.
	data := a.buildSSEStatusData(true)
	var payload map[string]any
	if err := json.Unmarshal(data, &payload); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"settings", "translation_store", "temp_storage", "model_revision", "update_result"} {
		if _, ok := payload[key]; !ok {
			t.Fatalf("SSE status payload missing required key %q", key)
		}
	}
}

func TestRegressionV029SSERoleDirtyIsolation(t *testing.T) {
	a := fixtureApp(t)
	h := a.ensureSSEHub()

	// Subscribe both admin and client once to populate both cached frames.
	_, unsubAdmin := a.subscribeSSE(true)
	_, unsubClient := a.subscribeSSE(false)
	unsubAdmin()
	unsubClient()

	// Mark status dirty.
	a.markStatusDirty()

	// A non-admin client subscribing must NOT clear the admin dirty flag!
	_, unsubClient2 := a.subscribeSSE(false)
	unsubClient2()

	// Now change extension pending pairings (admin-only visible field).
	a.pairingMu.Lock()
	a.pendingPairings = map[string]*PairingTicket{
		"req-iso": {
			RequestID:  "req-iso",
			Code:       "123456",
			ClientType: clientTypeT3PowerTools,
			ClientID:   "t3-iso-1",
			Status:     "pending",
			CreatedAt:  time.Now().UTC(),
			ExpiresAt:  time.Now().UTC().Add(5 * time.Minute),
		},
	}
	a.pairingMu.Unlock()

	subAdmin2, unsubAdmin2 := a.subscribeSSE(true)
	defer unsubAdmin2()
	statusFrame, _, _, _ := subAdmin2.drain()
	if !bytes.Contains(statusFrame, []byte("req-iso")) {
		t.Fatalf("admin subscriber received stale status after client subscription cleared dirty flag (hub=%p): %s", h, string(statusFrame))
	}
}

func TestRegressionV029TokenRotateClosesHTTPSSE(t *testing.T) {
	a := fixtureApp(t)
	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	oldToken := a.token()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+"/api/v1/events", nil)
	req.Header.Set("Authorization", "Bearer "+oldToken)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	closedCh := make(chan struct{})
	initCh := make(chan struct{})
	go func() {
		defer close(closedCh)
		sc := bufio.NewScanner(resp.Body)
		first := true
		for sc.Scan() {
			if first && sc.Text() != "" {
				first = false
				close(initCh)
			}
		}
		_, _ = io.Copy(io.Discard, resp.Body)
	}()

	select {
	case <-initCh:
	case <-time.After(800 * time.Millisecond):
		t.Fatal("did not receive initial SSE bytes")
	}

	if w := request(t, a, "POST", "/api/v1/token/rotate", `{}`, true); w.Code != 200 {
		t.Fatalf("token/rotate failed: %d %s", w.Code, w.Body.String())
	}

	select {
	case <-closedCh:
	case <-time.After(800 * time.Millisecond):
		t.Fatal("existing HTTP SSE connection was not closed after token/rotate")
	}
}

func TestRegressionV029CacheClearByRouteModelNotifies(t *testing.T) {
	a := fixtureApp(t)
	st := a.root().ensureTranslationStore()
	if st == nil {
		t.Fatal("store unavailable")
	}
	if err := st.EnqueueModelCache([]store.ModelCacheEntry{
		{Source: "Hello world", Translation: "你好世界", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_1:gpt-4o:p1-tv1-g0123456789ab"},
		{Source: "Good morning", Translation: "早上好", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_1:gpt-4o:p1-tv2-gabcdef012345"},
		{Source: "Keep me", Translation: "保留我", SourceLang: "en", TargetLang: "zh-CN", Channel: "cloud", Scope: "cloud:ch_2:gpt-4o:p1-tv1"},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	sub, unsub := a.subscribeEvents()
	defer unsub()

	w := request(t, a, "POST", "/api/v1/cache/clear", `{"route_id":"ch_1","model":"gpt-4o"}`, true)
	if w.Code != 200 {
		t.Fatalf("cache/clear failed: %d %s", w.Code, w.Body.String())
	}
	var resp struct {
		Cleared int64 `json:"cleared"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Cleared != 2 {
		t.Fatalf("expected 2 cleared entries across -g/-tvN scopes, got %d (%s)", resp.Cleared, w.Body.String())
	}
	select {
	case <-sub:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("cache/clear did not notify event subscribers")
	}
}

func TestRegressionV029StatusCacheSingleflightAndGen(t *testing.T) {
	a := fixtureApp(t)
	origScanner := tempStorageScanner
	defer func() { tempStorageScanner = origScanner }()

	entered := make(chan struct{}, 10)
	release := make(chan struct{})
	var scanVal atomic.Int64
	scanVal.Store(100)
	var calls atomic.Int64
	tempStorageScanner = func(string) TempStorageSummary {
		n := calls.Add(1)
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
		return TempStorageSummary{TotalBytes: scanVal.Load() + n}
	}

	a.invalidateTempStorageCache()

	// 1. Concurrent cold reads must coalesce into a single scan.
	const callers = 8
	var wg sync.WaitGroup
	wg.Add(callers)
	results := make([]int64, callers)
	for i := 0; i < callers; i++ {
		i := i
		go func() {
			defer wg.Done()
			results[i] = a.cachedTempStorage().TotalBytes
		}()
	}
	<-entered
	// Give the remaining callers time to join the singleflight waiter.
	time.Sleep(30 * time.Millisecond)
	close(release)
	wg.Wait()
	if c := calls.Load(); c != 1 {
		t.Fatalf("expected 1 singleflight scan for %d concurrent callers, got %d", callers, c)
	}
	for i, got := range results {
		if got != 101 {
			t.Fatalf("caller %d got unexpected TotalBytes=%d, want 101", i, got)
		}
	}

	// 2. Stale scan must NOT overwrite cache after invalidateTempStorageCache().
	entered2 := make(chan struct{}, 2)
	release2 := make(chan struct{})
	scanVal.Store(200)
	tempStorageScanner = func(string) TempStorageSummary {
		n := calls.Add(1)
		select {
		case entered2 <- struct{}{}:
		default:
		}
		if n == 2 {
			<-release2
			return TempStorageSummary{TotalBytes: 222}
		}
		return TempStorageSummary{TotalBytes: 333}
	}
	a.invalidateTempStorageCache()
	staleDone := make(chan TempStorageSummary, 1)
	go func() {
		staleDone <- a.cachedTempStorage()
	}()
	<-entered2
	// Invalidate while scan #2 is still running.
	a.invalidateTempStorageCache()
	close(release2)
	<-staleDone

	// Next read MUST perform a fresh scan (#3) and cache 333 instead of stale 222.
	fresh := a.cachedTempStorage()
	if fresh.TotalBytes != 333 || calls.Load() != 3 {
		t.Fatalf("stale scan overwrote invalidated cache: got TotalBytes=%d calls=%d, want 333/3", fresh.TotalBytes, calls.Load())
	}
	// Update-status gen guard sanity check.
	origUpd := updateStatusReader
	defer func() { updateStatusReader = origUpd }()
	uEntered := make(chan struct{}, 2)
	uRelease := make(chan struct{})
	var uCalls atomic.Int64
	updateStatusReader = func(string) map[string]any {
		n := uCalls.Add(1)
		if n == 1 {
			uEntered <- struct{}{}
			<-uRelease
			return map[string]any{"version": "stale"}
		}
		return map[string]any{"version": "fresh"}
	}
	a.invalidateUpdateStatusCache()
	uDone := make(chan struct{})
	go func() {
		defer close(uDone)
		_ = a.cachedUpdateStatus()
	}()
	<-uEntered
	a.invalidateUpdateStatusCache()
	close(uRelease)
	<-uDone
	gotUpd := a.cachedUpdateStatus()
	if gotUpd["version"] != "fresh" || uCalls.Load() != 2 {
		t.Fatalf("stale update-status overwrote invalidated cache: got=%v calls=%d", gotUpd, uCalls.Load())
	}
}

func TestRegressionV029Window1mExpiry(t *testing.T) {
	a := fixtureApp(t)
	stats := a.ensureStats()

	now := time.Now().UTC()
	// Seed a bucket 59 seconds in the past so it expires in ~1s.
	seedAt := time.Unix(now.Unix()-59, 0).UTC()
	stats.recordSuccess(seedAt, statsClient{Key: "manager", Type: "manager", ID: "manager"}, "local", "m", "hi", 10, false)

	exp, ok := stats.nextWindowExpiry(now)
	if !ok {
		t.Fatal("expected nextWindowExpiry to report upcoming expiry")
	}
	edge, okEdge := a.nextSSEEdge(now)
	if !okEdge || !edge.Equal(exp) {
		t.Fatalf("expected nextSSEEdge %v to match nextWindowExpiry %v", edge, exp)
	}

	srv := httptest.NewServer(a.Handler())
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3500*time.Millisecond)
	defer cancel()
	ch, closeFn := o2ReadSSE(ctx, t, srv.URL, a.token())
	defer closeFn()

	sawNonZero := false
	sawZeroAfterExpiry := false
	deadline := time.After(2800 * time.Millisecond)
	for !sawZeroAfterExpiry {
		select {
		case f, ok := <-ch:
			if !ok {
				t.Fatal("SSE closed before window_1m expired")
			}
			if f.Event != "live" {
				continue
			}
			var snap LiveSnapshot
			if err := json.Unmarshal([]byte(f.Data), &snap); err != nil {
				t.Fatal(err)
			}
			if snap.Window1m.Segments > 0 {
				sawNonZero = true
			} else if sawNonZero && snap.Window1m.Segments == 0 {
				sawZeroAfterExpiry = true
			}
		case <-deadline:
			t.Fatalf("window_1m did not auto-zero on edge expiry (sawNonZero=%v)", sawNonZero)
		}
	}
	// U4（主人 2026-12-26 拍板「成功率看近 1 小时」）新增 window_1h：1m 窗归零后唯一剩下的边沿
	// 必须是该段所在分钟桶离开 1 小时窗的时刻，不能残留任何 1m 级边沿。
	wantEdge := time.Unix((seedAt.Unix()/60+liveWindowMinutes)*60, 0).UTC()
	if rest, hasMore := stats.nextWindowExpiry(time.Now().UTC()); !hasMore || !rest.Equal(wantEdge) {
		t.Fatalf("expected only the window_1h edge %v after window_1m zeroed, got %v (has=%v)", wantEdge, rest, hasMore)
	}
}

func TestRegressionV029SubscribeDesktopEventsAndTokenRotate(t *testing.T) {
	a := fixtureApp(t)
	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	type desktopEv struct {
		event   string
		payload string
	}
	evCh := make(chan desktopEv, 32)
	unsubDesktop := a.SubscribeDesktopEvents(func(event string, payload []byte) {
		evCh <- desktopEv{event: event, payload: string(payload)}
	})

	var gotStatus, gotLive bool
	deadline := time.After(600 * time.Millisecond)
	for !(gotStatus && gotLive) {
		select {
		case ev := <-evCh:
			if !json.Valid([]byte(ev.payload)) {
				t.Fatalf("desktop event %q payload is not pure JSON: %q", ev.event, ev.payload)
			}
			if ev.event == "status" {
				gotStatus = true
			} else if ev.event == "live" {
				gotLive = true
			}
		case <-deadline:
			t.Fatalf("expected initial desktop status and live payloads, got status=%v live=%v", gotStatus, gotLive)
		}
	}

	// Open an HTTP SSE connection alongside the desktop subscriber.
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+"/api/v1/events", nil)
	req.Header.Set("Authorization", "Bearer "+a.token())
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	httpClosed := make(chan struct{})
	httpInit := make(chan struct{})
	go func() {
		defer close(httpClosed)
		sc := bufio.NewScanner(resp.Body)
		first := true
		for sc.Scan() {
			if first && sc.Text() != "" {
				first = false
				close(httpInit)
			}
		}
		_, _ = io.Copy(io.Discard, resp.Body)
	}()
	select {
	case <-httpInit:
	case <-time.After(600 * time.Millisecond):
		t.Fatal("missing initial HTTP SSE bytes")
	}

	// Token rotate must close HTTP SSE but keep desktop bridge alive.
	if w := request(t, a, "POST", "/api/v1/token/rotate", `{}`, true); w.Code != 200 {
		t.Fatalf("token/rotate failed: %d %s", w.Code, w.Body.String())
	}
	select {
	case <-httpClosed:
	case <-time.After(800 * time.Millisecond):
		t.Fatal("HTTP SSE was not closed after token/rotate")
	}

	// Desktop bridge must still receive a subsequent status update.
	if w := request(t, a, "POST", "/api/v1/settings", `{"theme":"light"}`, true); w.Code != 200 {
		t.Fatalf("settings failed: %d %s", w.Code, w.Body.String())
	}
	gotLight := false
	deadline = time.After(600 * time.Millisecond)
	for !gotLight {
		select {
		case ev := <-evCh:
			if ev.event == "status" && bytes.Contains([]byte(ev.payload), []byte(`"theme":"light"`)) {
				gotLight = true
			}
		case <-deadline:
			t.Fatal("desktop event bridge was disconnected by token/rotate")
		}
	}

	unsubDesktop()
	hub := a.ensureSSEHub()
	hub.mu.Lock()
	remaining := len(hub.subs)
	hub.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected 0 sseHub subscribers after unsub, got %d", remaining)
	}
}

func TestRegressionV029InflightCoalescedAndDirectStream(t *testing.T) {
	a := fixtureApp(t)
	releaseCloud := make(chan struct{})
	cloudEntered := make(chan struct{}, 4)
	fake := o2FakeOpenAIServer(t, func(w http.ResponseWriter, r *http.Request, body []byte) {
		select {
		case cloudEntered <- struct{}{}:
		default:
		}
		select {
		case <-releaseCloud:
		case <-r.Context().Done():
			return
		}
		o2WriteOpenAIResp(w, "合成译文")
	})
	o2SetupCloudChannel(t, a, fake.URL+"/v1", "fake-o2")

	reqBody, _ := json.Marshal(map[string]any{
		"segments":    []map[string]any{{"index": 0, "source": "Coalesce this exact sentence for direct stream test.", "priority": 0}},
		"source_lang": "en",
		"target_lang": "zh-CN",
		"domain":      "general",
	})

	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()
	lines1 := make(chan string, 8)
	done1 := make(chan error, 1)
	go func() {
		done1 <- a.RunTranslateStreamDirect(ctx1, reqBody, "", func(line []byte) {
			lines1 <- string(line)
		})
	}()
	<-cloudEntered

	// Second concurrent request for the same segment must coalesce.
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	done2 := make(chan error, 1)
	go func() {
		done2 <- a.RunTranslateStreamDirect(ctx2, reqBody, "", func([]byte) {})
	}()

	var unique, coalesced int
	deadline := time.Now().Add(800 * time.Millisecond)
	for time.Now().Before(deadline) {
		unique, coalesced = inflightCounts(a)
		if unique == 1 && coalesced == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if unique != 1 || coalesced != 1 {
		close(releaseCloud)
		t.Fatalf("expected inflight unique=1 coalesced=1, got unique=%d coalesced=%d", unique, coalesced)
	}
	snap := a.buildLiveSnapshot(time.Now().UTC())
	if snap.InflightCoalesced != 1 {
		close(releaseCloud)
		t.Fatalf("expected LiveSnapshot.InflightCoalesced==1, got %d", snap.InflightCoalesced)
	}

	// Cancel waiter 2; coalesced drops to 0 while unique stays 1.
	cancel2()
	<-done2
	deadline = time.Now().Add(800 * time.Millisecond)
	for time.Now().Before(deadline) {
		unique, coalesced = inflightCounts(a)
		if unique == 1 && coalesced == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if unique != 1 || coalesced != 0 {
		close(releaseCloud)
		t.Fatalf("after cancelling waiter 2, expected unique=1 coalesced=0, got unique=%d coalesced=%d", unique, coalesced)
	}

	// Release cloud call; leader receives segment and done without trailing newline and recorded as manager.
	close(releaseCloud)
	if err := <-done1; err != nil {
		t.Fatalf("RunTranslateStreamDirect failed: %v", err)
	}
	close(lines1)
	sawSegment := false
	sawDone := false
	for ln := range lines1 {
		if bytes.Contains([]byte(ln), []byte("\n")) {
			t.Fatalf("onLine received trailing/embedded newline: %q", ln)
		}
		var ev map[string]any
		if err := json.Unmarshal([]byte(ln), &ev); err != nil {
			t.Fatalf("invalid JSON line %q: %v", ln, err)
		}
		if ev["type"] == "segment" && ev["translation"] == "合成译文" {
			sawSegment = true
		}
		if ev["type"] == "done" {
			sawDone = true
		}
	}
	if !sawSegment || !sawDone {
		t.Fatalf("expected segment and done lines, got segment=%v done=%v", sawSegment, sawDone)
	}
	stResp := a.ensureStats().query(time.Now(), "today", nil, nil)
	foundManager := false
	for _, c := range stResp.Clients {
		if c.ClientType == "manager" && c.SuccessCount >= 1 {
			foundManager = true
		}
	}
	if !foundManager {
		t.Fatalf("expected RunTranslateStreamDirect stats recorded as manager, got %+v", stResp.Clients)
	}
}
