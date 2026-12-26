package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func setupStreamDisconnectApp(t *testing.T, handler http.HandlerFunc) (*App, *httptest.Server) {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(func() {
		srv.CloseClientConnections()
		srv.Close()
	})
	a := fixtureApp(t)
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_disc",
		Label:    "Disc",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  srv.URL,
		APIKey:   "sk-disc-test",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_disc"}
	a.mu.Unlock()
	return a, srv
}

func TestStreamDisconnectCancelsUpstreamAndNoLeak(t *testing.T) {
	entered := make(chan struct{}, 1)
	canceled := make(chan struct{}, 1)
	release := make(chan struct{})
	defer close(release)

	a, _ := setupStreamDisconnectApp(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		select {
		case entered <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
			select {
			case canceled <- struct{}{}:
			default:
			}
		case <-release:
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"late"}}]}`))
		}
	})

	h := a.Handler()
	baseGoroutines := runtime.NumGoroutine()

	payload, _ := json.Marshal(map[string]any{
		"source_lang": "en",
		"target_lang": "zh-CN",
		"routing":     "cloud-only",
		"segments":    []map[string]any{{"index": 0, "source": "Disconnect single waiter"}},
	})
	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload)).WithContext(ctx)
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()

	done := make(chan struct{})
	go func() {
		defer close(done)
		h.ServeHTTP(rec, req)
	}()

	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("upstream never received stream request")
	}

	cancel()

	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream request was not canceled within 2s after client disconnect")
	}

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("stream handler did not return within 2s after client disconnect")
	}

	// Allow transient runtime goroutines (e.g. HTTP transport teardown) to settle.
	var afterGoroutines int
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		afterGoroutines = runtime.NumGoroutine()
		if afterGoroutines <= baseGoroutines+4 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if afterGoroutines > baseGoroutines+4 {
		t.Fatalf("possible goroutine leak: before=%d after=%d", baseGoroutines, afterGoroutines)
	}
}

func TestStreamDisconnectSharedInflight(t *testing.T) {
	t.Run("one_waiter_remains_upstream_not_canceled", func(t *testing.T) {
		var calls atomic.Int32
		var upstreamCanceled atomic.Bool
		entered := make(chan struct{}, 1)
		release := make(chan struct{})
		var releaseOnce sync.Once
		doRelease := func() { releaseOnce.Do(func() { close(release) }) }
		defer doRelease()

		a, _ := setupStreamDisconnectApp(t, func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			calls.Add(1)
			select {
			case entered <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				upstreamCanceled.Store(true)
			case <-release:
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"共享译文"}}]}`))
			}
		})

		h := a.Handler()
		payload, _ := json.Marshal(map[string]any{
			"source_lang": "en",
			"target_lang": "zh-CN",
			"routing":     "cloud-only",
			"segments":    []map[string]any{{"index": 0, "source": "Shared inflight keep alive"}},
		})

		ctx1, cancel1 := context.WithCancel(context.Background())
		req1 := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload)).WithContext(ctx1)
		req1.Header.Set("Authorization", "Bearer "+a.token())
		req1.Header.Set("Content-Type", "application/json")
		rec1 := httptest.NewRecorder()

		req2 := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload))
		req2.Header.Set("Authorization", "Bearer "+a.token())
		req2.Header.Set("Content-Type", "application/json")
		rec2 := httptest.NewRecorder()

		done1 := make(chan struct{})
		done2 := make(chan struct{})
		go func() {
			defer close(done1)
			h.ServeHTTP(rec1, req1)
		}()
		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			cancel1()
			t.Fatal("first waiter never reached upstream")
		}
		go func() {
			defer close(done2)
			h.ServeHTTP(rec2, req2)
		}()

		// Give waiter 2 time to attach to the in-flight flight.
		time.Sleep(150 * time.Millisecond)
		cancel1()
		select {
		case <-done1:
		case <-time.After(2 * time.Second):
			t.Fatal("first waiter did not exit after cancel")
		}

		// Wait briefly to confirm upstream stays alive while waiter 2 is still connected.
		time.Sleep(250 * time.Millisecond)
		if upstreamCanceled.Load() {
			t.Fatal("upstream was canceled even though waiter 2 is still connected")
		}

		doRelease()
		select {
		case <-done2:
		case <-time.After(3 * time.Second):
			t.Fatal("waiter 2 did not finish")
		}
		if calls.Load() != 1 {
			t.Fatalf("expected 1 shared upstream call, got %d", calls.Load())
		}
		if !strings.Contains(rec2.Body.String(), "共享译文") {
			t.Fatalf("expected waiter 2 to receive translation, got %s", rec2.Body.String())
		}
	})

	t.Run("all_waiters_disconnect_cancels_upstream", func(t *testing.T) {
		var calls atomic.Int32
		entered := make(chan struct{}, 1)
		canceled := make(chan struct{}, 1)
		release := make(chan struct{})
		defer close(release)

		a, _ := setupStreamDisconnectApp(t, func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			calls.Add(1)
			select {
			case entered <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				select {
				case canceled <- struct{}{}:
				default:
				}
			case <-release:
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"should not arrive"}}]}`))
			}
		})

		h := a.Handler()
		baseGoroutines := runtime.NumGoroutine()
		payload, _ := json.Marshal(map[string]any{
			"source_lang": "en",
			"target_lang": "zh-CN",
			"routing":     "cloud-only",
			"segments":    []map[string]any{{"index": 0, "source": "Shared inflight all cancel"}},
		})

		ctx1, cancel1 := context.WithCancel(context.Background())
		req1 := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload)).WithContext(ctx1)
		req1.Header.Set("Authorization", "Bearer "+a.token())
		req1.Header.Set("Content-Type", "application/json")
		rec1 := httptest.NewRecorder()

		ctx2, cancel2 := context.WithCancel(context.Background())
		req2 := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload)).WithContext(ctx2)
		req2.Header.Set("Authorization", "Bearer "+a.token())
		req2.Header.Set("Content-Type", "application/json")
		rec2 := httptest.NewRecorder()

		done1 := make(chan struct{})
		done2 := make(chan struct{})
		go func() {
			defer close(done1)
			h.ServeHTTP(rec1, req1)
		}()
		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			cancel1()
			cancel2()
			t.Fatal("first waiter never reached upstream")
		}
		go func() {
			defer close(done2)
			h.ServeHTTP(rec2, req2)
		}()
		time.Sleep(150 * time.Millisecond)

		cancel1()
		select {
		case <-done1:
		case <-time.After(2 * time.Second):
			cancel2()
			t.Fatal("waiter 1 did not exit")
		}
		// Should still not be canceled after only waiter 1 leaves.
		select {
		case <-canceled:
			cancel2()
			t.Fatal("upstream canceled before last waiter left")
		case <-time.After(150 * time.Millisecond):
		}

		cancel2()
		select {
		case <-canceled:
		case <-time.After(2 * time.Second):
			t.Fatal("upstream was not canceled within 2s after all waiters disconnected")
		}
		select {
		case <-done1:
		case <-time.After(time.Second):
		}
		select {
		case <-done2:
		case <-time.After(2 * time.Second):
			t.Fatal("waiter 2 did not exit after cancel")
		}
		if calls.Load() != 1 {
			t.Fatalf("expected 1 shared upstream call, got %d", calls.Load())
		}

		var afterGoroutines int
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			afterGoroutines = runtime.NumGoroutine()
			if afterGoroutines <= baseGoroutines+4 {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if afterGoroutines > baseGoroutines+4 {
			t.Fatalf("possible goroutine leak: before=%d after=%d", baseGoroutines, afterGoroutines)
		}
	})
}
