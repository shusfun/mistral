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

func TestPluginModeBlocksSelfUpdateEndpoints(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatalf("app.New failed: %v", err)
	}
	defer a.Close()
	a.SetPluginMode(true)

	h := a.Handler()
	for _, path := range []string{"/api/v1/update/check", "/api/v1/update/install"} {
		t.Run(path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19820"+path, nil)
			req.Header.Set("Authorization", "Bearer "+a.token())
			req.Host = "127.0.0.1:19820"
			rr := httptest.NewRecorder()
			h.ServeHTTP(rr, req)
			if rr.Code != http.StatusConflict {
				t.Fatalf("status = %d, want %d, body=%s", rr.Code, http.StatusConflict, rr.Body.String())
			}
			if !strings.Contains(rr.Body.String(), "plugin_managed_updates") {
				t.Fatalf("body = %s, want plugin_managed_updates", rr.Body.String())
			}
		})
	}
}

func TestNewPluginDefaultIdleAndStandaloneBootstrapBlocked(t *testing.T) {
	pluginDir := t.TempDir()
	pa, err := NewPlugin("127.0.0.1:0", pluginDir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	defer pa.Close()
	pa.mu.Lock()
	idle := pa.config.IdleMinutes
	pa.mu.Unlock()
	if idle != pluginDefaultIdleMinutes {
		t.Fatalf("plugin default IdleMinutes = %d, want %d", idle, pluginDefaultIdleMinutes)
	}

	standaloneDir := t.TempDir()
	sa, err := New("127.0.0.1:0", standaloneDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	defer sa.Close()
	srv := httptest.NewServer(sa.Handler())
	defer srv.Close()
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/session/code", nil)
	req.Header.Set("X-Mistral-Bootstrap-Key", strings.Repeat("f", 64))
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("session/code standalone request failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("standalone session/code with bootstrap header = %d, want 401", resp.StatusCode)
	}
}

func TestHealthzBusyCoversOperationsOCRAndSSE(t *testing.T) {
	a, err := NewPlugin("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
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

	// Idle state: busy=false, well under hostsvc's 4 KiB limit.
	h, n := checkHealth()
	if n >= 4096 {
		t.Fatalf("/healthz body length = %d, must be < 4096", n)
	}
	if h["busy"] != false || h["service"] != "mistral" {
		t.Fatalf("idle /healthz = %+v, want busy=false", h)
	}

	// OCR install operation running -> busy=true.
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

	// Active SSE connection -> busy=true, closed -> busy=false.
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
	// Read initial bytes so handler has definitely incremented activeSSE.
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
