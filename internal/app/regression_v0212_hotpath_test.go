package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestRegressionV0212_TimeoutMapsToCloudTimeoutAndBackoff(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(500 * time.Millisecond):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"译文"}}]}`))
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()

	// Use HTTP client timeout via doJSONRequest directly so ctx.Err() is nil while client.Do times out.
	_, _, _, err := doJSONRequest(context.Background(), http.MethodPost, srv.URL, nil, map[string]any{"x": 1}, 60*time.Millisecond)
	if err == nil {
		t.Fatal("expected timeout error")
	}
	var pe *protocolHTTPError
	if !errors.As(err, &pe) {
		t.Fatalf("expected *protocolHTTPError, got %T: %v", err, err)
	}
	if pe.Code != "cloud_timeout" || !pe.Transient {
		t.Fatalf("doJSONRequest timeout got Code=%q Transient=%v, want cloud_timeout/true", pe.Code, pe.Transient)
	}
	if !isAdaptiveBackoffError(err) {
		t.Fatalf("timeout error must trigger adaptive backoff: %v", err)
	}

	// Verify channel limiter actually halves 8 -> 4 on this error.
	lim := newCloudChannelLimiter()
	if !lim.recordBackoff(time.Now().UTC().Add(5 * time.Second)) {
		t.Fatal("expected limiter backoff 8->4")
	}
	if got, _ := lim.snapshot(); got != 4 {
		t.Fatalf("limiter limit = %d, want 4", got)
	}

	// Also verify context deadline exceeded (not external cancel) maps to cloud_timeout.
	dctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, _, _, derr := doJSONRequest(dctx, http.MethodPost, srv.URL, nil, map[string]any{"x": 1}, 5*time.Second)
	if derr == nil || derr.Error() != "cloud_timeout" {
		t.Fatalf("deadline exceeded context got %v, want cloud_timeout", derr)
	}
	if !isAdaptiveBackoffError(derr) {
		t.Fatalf("deadline exceeded error must trigger adaptive backoff: %v", derr)
	}

	// External cancellation must still map to "cancelled".
	cctx, ccancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(30 * time.Millisecond)
		ccancel()
	}()
	_, _, _, cerr := doJSONRequest(cctx, http.MethodPost, srv.URL, nil, map[string]any{"x": 1}, 5*time.Second)
	if cerr == nil || cerr.Error() != "cancelled" {
		t.Fatalf("explicit cancel got %v, want cancelled", cerr)
	}
}

func TestRegressionV0212_ResponseBodyOver4MiBReturnsTruncatedError(t *testing.T) {
	oversized := bytes.Repeat([]byte("a"), (4<<20)+1024)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(oversized)
	}))
	defer srv.Close()

	_, _, _, err := doJSONRequest(context.Background(), http.MethodGet, srv.URL, nil, nil, 5*time.Second)
	if err == nil {
		t.Fatal("expected cloud_response_truncated error for >4MiB body")
	}
	var pe *protocolHTTPError
	if !errors.As(err, &pe) || pe.Code != "cloud_response_truncated" || !pe.Transient {
		t.Fatalf("doJSONRequest >4MiB got %#v, want cloud_response_truncated Transient=true", err)
	}

	_, dlErr := callDeepLSingleWithMetaTerms(context.Background(), srv.URL, "dl-key:fx", "Hello", "zh-CN", "", nil)
	if dlErr == nil {
		t.Fatal("expected cloud_response_truncated from DeepL for >4MiB body")
	}
	var dpe *protocolHTTPError
	if !errors.As(dlErr, &dpe) || dpe.Code != "cloud_response_truncated" || !dpe.Transient {
		t.Fatalf("DeepL >4MiB got %#v, want cloud_response_truncated Transient=true", dlErr)
	}

	a := fixtureApp(t)
	_, cErr := a.callChatModelSingle(context.Background(), srv.URL, "sk-test", "gpt-test", "gpt-test", "Hello world", "zh-CN", "")
	if cErr == nil {
		t.Fatal("expected cloud_response_truncated from callChatModelSingle for >4MiB body")
	}
	var cpe *protocolHTTPError
	if !errors.As(cErr, &cpe) || cpe.Code != "cloud_response_truncated" || !cpe.Transient {
		t.Fatalf("callChatModelSingle >4MiB got %#v, want cloud_response_truncated Transient=true", cErr)
	}
}

func TestRegressionV0212_BatchCoordinatorDetachDoesNotClearNewRouteWaiter(t *testing.T) {
	// Reproduce end-to-end: when member 0 detaches from a queued batch and re-registers
	// a new waiter on the route semaphore, the batch coordinator completing chSem.wait
	// must NOT clear member 0's new routeWaiter.
	blockFirst := make(chan struct{})
	releaseBatch := make(chan struct{})
	var reqCount atomic.Int32
	blockerStarted := make(chan struct{}, 4)
	var batchSawRelease sync.Once
	detachedStarted := make(chan struct{}, 4)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := reqCount.Add(1)
		if n == 1 {
			select {
			case blockerStarted <- struct{}{}:
			default:
			}
			<-blockFirst
		}
		if n == 2 {
			select {
			case detachedStarted <- struct{}{}:
			default:
			}
			select {
			case <-releaseBatch:
			case <-r.Context().Done():
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"[{\"id\":\"t0\",\"text\":\"译0\"},{\"id\":\"t1\",\"text\":\"译1\"}]"}}]}`))
	}))
	defer srv.Close()
	defer close(releaseBatch)

	a := fixtureApp(t)
	chID := "ch_detach"
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       chID,
		Label:    "Detach",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  srv.URL,
		APIKey:   "sk-detach",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{chID}
	a.mu.Unlock()

	// Set concurrency limit to 1 so queued batch waits deterministically.
	lim := a.ensureChannelLimiter(chID)
	lim.limit = 1
	lim.sem.setLimit(1)

	// 1. Occupy the single slot.
	bctx, bcancel := context.WithCancel(context.Background())
	defer bcancel()
	blockerDone := make(chan struct{})
	go func() {
		defer close(blockerDone)
		body, _ := json.Marshal(map[string]any{
			"segments":    []map[string]any{{"index": 0, "source": "Blocker sentence here.", "priority": 0}},
			"source_lang": "en", "target_lang": "zh-CN", "routing": "cloud-only",
		})
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(body))
		req = req.WithContext(bctx)
		req.Host = "127.0.0.1:19820"
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		a.Handler().ServeHTTP(w, req)
	}()
	select {
	case <-blockerStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("blocker request never reached upstream")
	}

	// 2. Submit a 2-segment priority-2 batch on stream "s-detach".
	sctx, scancel := context.WithCancel(context.Background())
	defer scancel()
	streamDone := make(chan struct{})
	go func() {
		defer close(streamDone)
		body, _ := json.Marshal(map[string]any{
			"stream_id":   "s-detach",
			"segments":    []map[string]any{{"index": 0, "source": "Batch alpha segment.", "priority": 2}, {"index": 1, "source": "Batch beta segment.", "priority": 2}},
			"source_lang": "en", "target_lang": "zh-CN", "routing": "cloud-only",
		})
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(body))
		req = req.WithContext(sctx)
		req.Host = "127.0.0.1:19820"
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		a.Handler().ServeHTTP(w, req)
	}()

	// Wait until stream "s-detach" is registered.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		a.streamMu.Lock()
		entry := a.streamQueues["s-detach"]
		a.streamMu.Unlock()
		if entry != nil {
			entry.mu.Lock()
			ready := len(entry.places) == 2
			entry.mu.Unlock()
			if ready {
				break
			}
		}
		time.Sleep(5 * time.Millisecond)
	}

	// 3. Promote index 0 from priority 2 -> 1 to detach it from the batch.
	// It immediately calls executeGroupFrom and registers a new priorityWaiter (prio 1) on lim.sem.
	p1 := doAdminJSON(t, a, "POST", "/api/v1/translate/priority", map[string]any{
		"stream_id": "s-detach",
		"updates":   []map[string]any{{"index": 0, "priority": 1}},
	})
	if p1.Code != 200 {
		t.Fatalf("first priority update failed: %d %s", p1.Code, p1.Body.String())
	}

	// Wait until detached member 0 is queued on lim.sem (total waiting: batch + detached = 2).
	waitDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitDeadline) {
		_, waiting := lim.snapshot()
		if waiting >= 2 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if _, waiting := lim.snapshot(); waiting < 2 {
		scancel()
		bcancel()
		<-blockerDone
		<-streamDone
		t.Fatalf("expected >= 2 waiters (batch + detached member), got %d", waiting)
	}

	// 4. Promote remaining batch member (index 1) from prio 2 -> 0 so the BATCH coordinator
	// wakes up FIRST ahead of detached member 0 (prio 1) when the blocker finishes.
	p2 := doAdminJSON(t, a, "POST", "/api/v1/translate/priority", map[string]any{
		"stream_id": "s-detach",
		"updates":   []map[string]any{{"index": 1, "priority": 0}},
	})
	if p2.Code != 200 {
		t.Fatalf("batch promote failed: %d %s", p2.Code, p2.Body.String())
	}

	// Release blocker; batch coordinator wakes, executes member 1 (which blocks on upstream n==2),
	// and must NOT wipe detached member 0's newly registered routeWaiter.
	batchSawRelease.Do(func() { close(blockFirst) })
	select {
	case <-detachedStarted:
	case <-time.After(2 * time.Second):
		scancel()
		bcancel()
		<-blockerDone
		<-streamDone
		t.Fatal("batch request never reached upstream after blocker released")
	}

	// 5. Detached member 0 is still waiting in lim.sem at prio 1. Reprioritizing it to 0 MUST succeed (updated == 1).
	p3 := doAdminJSON(t, a, "POST", "/api/v1/translate/priority", map[string]any{
		"stream_id": "s-detach",
		"updates":   []map[string]any{{"index": 0, "priority": 0}},
	})
	var p3Resp struct {
		Updated int `json:"updated"`
	}
	_ = json.Unmarshal(p3.Body.Bytes(), &p3Resp)
	scancel()
	bcancel()
	<-blockerDone
	<-streamDone
	if p3.Code != 200 || p3Resp.Updated != 1 {
		t.Fatalf("expected detached member's new routeWaiter to remain reprioritizable (updated=1), got code=%d body=%s", p3.Code, p3.Body.String())
	}
}
