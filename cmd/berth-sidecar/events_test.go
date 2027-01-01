package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSidecarStreamTranslateEmitsEventsAndDone(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/translate/stream" {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
		flusher, _ := w.(http.Flusher)
		_, _ = fmt.Fprintln(w, `{"type":"stage","stage":"starting_engine"}`)
		if flusher != nil {
			flusher.Flush()
		}
		_, _ = fmt.Fprintln(w, `{"type":"segment","index":0,"source":"Hello","translation":"你好","channel":"local","source_kind":"local"}`)
		if flusher != nil {
			flusher.Flush()
		}
		_, _ = fmt.Fprintln(w, `{"type":"done","total":1,"completed":1,"failed":0}`)
		if flusher != nil {
			flusher.Flush()
		}
	}))
	defer srv.Close()

	sc := newSidecar(func(k string) string {
		if k == envServiceInferURL {
			return srv.URL
		}
		return ""
	}, srv.Client())
	sc.dataDir = t.TempDir()
	sc.tokenLoader = func(string) (string, error) { return "test-admin-token", nil }

	input := `{"jsonrpc":"2.0","id":"req-stream-1","method":"mistral.translate.stream","params":{"target_lang":"zh-CN","segments":[{"index":0,"source":"Hello"}]}}` + "\n"
	var out bytes.Buffer
	if err := sc.serve(strings.NewReader(input), &out); err != nil {
		t.Fatalf("serve failed: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 4 {
		t.Fatalf("expected 3 event notifications + 1 rpc response, got %d:\n%s", len(lines), out.String())
	}
	for i := 0; i < 3; i++ {
		var ev struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Method  string          `json:"method"`
			Params  struct {
				Topic     string         `json:"topic"`
				RequestID string         `json:"request_id"`
				Data      map[string]any `json:"data"`
			} `json:"params"`
		}
		if err := json.Unmarshal([]byte(lines[i]), &ev); err != nil {
			t.Fatalf("unmarshal event %d: %v", i, err)
		}
		if len(ev.ID) != 0 {
			t.Fatalf("event %d must not carry id, got %s", i, string(ev.ID))
		}
		if ev.Method != "event" || ev.Params.Topic != "translate.stream" || ev.Params.RequestID != "req-stream-1" {
			t.Fatalf("unexpected event %d envelope: %+v", i, ev)
		}
	}

	var resp rpcResponse
	if err := json.Unmarshal([]byte(lines[3]), &resp); err != nil {
		t.Fatalf("unmarshal final response: %v", err)
	}
	if resp.Error != nil {
		t.Fatalf("unexpected error: %+v", resp.Error)
	}
	resMap, _ := resp.Result.(map[string]any)
	if resMap["type"] != "done" {
		t.Fatalf("expected done payload in final result, got %+v", resp.Result)
	}
}

func TestSidecarStreamTranslateCancelAbortsUpstream(t *testing.T) {
	started := make(chan struct{}, 1)
	aborted := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.WriteHeader(http.StatusOK)
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case started <- struct{}{}:
		default:
		}
		<-r.Context().Done()
		select {
		case aborted <- struct{}{}:
		default:
		}
	}))
	defer srv.Close()

	sc := newSidecar(func(k string) string {
		if k == envServiceInferURL {
			return srv.URL
		}
		return ""
	}, srv.Client())
	sc.dataDir = t.TempDir()
	sc.tokenLoader = func(string) (string, error) { return "test-admin-token", nil }

	pr, pw := io.Pipe()
	var out bytes.Buffer
	done := make(chan error, 1)
	go func() {
		done <- sc.serve(pr, &out)
	}()

	_, _ = io.WriteString(pw, `{"jsonrpc":"2.0","id":"req-cancel-1","method":"mistral.translate.stream","params":{"target_lang":"zh-CN","segments":[{"index":0,"source":"Slow"}]}}`+"\n")
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream stream did not start")
	}
	_, _ = io.WriteString(pw, `{"jsonrpc":"2.0","method":"cancel","params":{"request_id":"req-cancel-1"}}`+"\n")
	select {
	case <-aborted:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream stream was not cancelled")
	}
	_, _ = io.WriteString(pw, `{"jsonrpc":"2.0","method":"shutdown"}`+"\n")
	_ = pw.Close()

	if err := <-done; err != nil {
		t.Fatalf("serve failed: %v", err)
	}
	if !strings.Contains(out.String(), `"cancelled"`) {
		t.Fatalf("expected cancelled response, got: %s", out.String())
	}
}

func TestSidecarSSEEventPumpForwardsStatusAndLive(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/events" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		_, _ = fmt.Fprint(w, ": ping\n\nevent: status\ndata: {\"version\":\"0.2.14\"}\n\nevent: live\ndata: {\"recent\":[]}\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		<-r.Context().Done()
	}))
	defer srv.Close()

	sc := newSidecar(func(k string) string {
		if k == envServiceInferURL {
			return srv.URL
		}
		return ""
	}, srv.Client())
	sc.dataDir = t.TempDir()
	sc.tokenLoader = func(string) (string, error) { return "test-admin-token", nil }
	sc.enableEvents = true

	pr, pw := io.Pipe()
	var out bytes.Buffer
	done := make(chan error, 1)
	go func() {
		done <- sc.serve(pr, &out)
	}()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		sc.outMu.Lock()
		got := out.String()
		sc.outMu.Unlock()
		if strings.Contains(got, `"service.status"`) && strings.Contains(got, `"service.live"`) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	_, _ = io.WriteString(pw, `{"jsonrpc":"2.0","method":"shutdown"}`+"\n")
	_ = pw.Close()
	if err := <-done; err != nil {
		t.Fatalf("serve failed: %v", err)
	}
	got := out.String()
	if !strings.Contains(got, `"service.status"`) || !strings.Contains(got, `"service.live"`) {
		t.Fatalf("expected service.status and service.live events, got:\n%s", got)
	}
}
