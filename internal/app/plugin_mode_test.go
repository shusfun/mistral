package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestDefaultIdleMinutes(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	defer a.Close()
	a.mu.Lock()
	idle := a.config.IdleMinutes
	a.mu.Unlock()
	if idle != defaultIdleMinutes {
		t.Fatalf("default IdleMinutes = %d, want %d", idle, defaultIdleMinutes)
	}
}

func TestHealthzBusyCoversOperationsOCRAndSSE(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	defer a.Close()

	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	checkHealth := func() (map[string]any, int) {
		t.Helper()
		resp, err := srv.Client().Get(srv.URL + "/healthz")
		if err != nil {
			t.Fatalf("GET /healthz: %v", err)
		}
		defer resp.Body.Close()
		var buf strings.Builder
		bufBytes := make([]byte, 0, 1024)
		tmp := make([]byte, 512)
		for {
			n, rerr := resp.Body.Read(tmp)
			if n > 0 {
				bufBytes = append(bufBytes, tmp[:n]...)
			}
			if rerr != nil {
				break
			}
		}
		buf.Write(bufBytes)
		var out map[string]any
		if err := json.Unmarshal(bufBytes, &out); err != nil {
			t.Fatalf("decode /healthz (%s): %v", buf.String(), err)
		}
		return out, len(bufBytes)
	}

	h, n := checkHealth()
	if n >= 4096 {
		t.Fatalf("/healthz body length = %d, must be < 4096", n)
	}
	if h["busy"] != false || h["service"] != "mistral" {
		t.Fatalf("idle /healthz = %+v, want busy=false", h)
	}

	a.mu.Lock()
	a.operations = append(a.operations, Operation{ID: "ocr-1", Kind: "ocr_install", State: "running", UpdatedAt: time.Now().UTC()})
	a.mu.Unlock()
	h, n = checkHealth()
	if n >= 4096 || h["busy"] != true || h["active_operations"] != float64(1) {
		t.Fatalf("ocr running /healthz = %+v (len=%d), want busy=true active_operations=1", h, n)
	}
	a.mu.Lock()
	a.operations[0].State = "success"
	a.mu.Unlock()

	sseCtx, sseCancel := context.WithCancel(context.Background())
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, srv.URL+"/api/v1/events", nil)
	sseReq.Header.Set("Authorization", "Bearer "+a.token())
	sseResp, err := srv.Client().Do(sseReq)
	if err != nil {
		t.Fatalf("GET /api/v1/events: %v", err)
	}
	if sseResp.StatusCode != http.StatusOK {
		_ = sseResp.Body.Close()
		sseCancel()
		t.Fatalf("SSE status = %d, want 200", sseResp.StatusCode)
	}
	first := make([]byte, 16)
	if _, err := sseResp.Body.Read(first); err != nil {
		_ = sseResp.Body.Close()
		sseCancel()
		t.Fatalf("read SSE initial frame: %v", err)
	}

	h, n = checkHealth()
	if n >= 4096 || h["busy"] != true || h["active_sse"] != float64(1) {
		_ = sseResp.Body.Close()
		sseCancel()
		t.Fatalf("SSE active /healthz = %+v (len=%d), want busy=true active_sse=1", h, n)
	}

	sseCancel()
	_ = sseResp.Body.Close()
	deadline := time.Now().Add(2 * time.Second)
	for {
		h, _ = checkHealth()
		if h["busy"] == false && h["active_sse"] == float64(0) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("after SSE close, /healthz stayed busy: %+v", h)
		}
		time.Sleep(25 * time.Millisecond)
	}
}
