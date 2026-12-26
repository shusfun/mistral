package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func invokeOne(t *testing.T, sc *sidecar, input string) rpcResponse {
	t.Helper()
	var out bytes.Buffer
	if err := sc.serve(context.Background(), strings.NewReader(input), &out); err != nil {
		t.Fatalf("serve failed: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 1 || lines[0] == "" {
		t.Fatalf("expected exactly 1 NDJSON line, got %q", out.String())
	}
	var resp rpcResponse
	if err := json.Unmarshal([]byte(lines[0]), &resp); err != nil {
		t.Fatalf("invalid response JSON %q: %v", lines[0], err)
	}
	return resp
}

func TestMistralStatusWithoutEnv(t *testing.T) {
	sc := newSidecar(func(string) string { return "" }, nil)
	resp := invokeOne(t, sc, `{"jsonrpc":"2.0","id":"req-1","method":"mistral.status","params":{}}`+"\n")
	if resp.Error != nil {
		t.Fatalf("unexpected error: %+v", resp.Error)
	}
	if string(resp.ID) != `"req-1"` {
		t.Fatalf("id = %s, want %q", resp.ID, "req-1")
	}
	raw, _ := json.Marshal(resp.Result)
	var res statusResult
	if err := json.Unmarshal(raw, &res); err != nil {
		t.Fatalf("decode result: %v", err)
	}
	if res.Running {
		t.Fatalf("expected running=false, got %+v", res)
	}
	if res.URL != "" || res.Health != nil {
		t.Fatalf("expected empty url/health when env absent, got %+v", res)
	}
}

func TestMistralStatusHealthy(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			t.Errorf("unexpected path: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"service":"mistral","version":"0.2.0","instance":"abc123"}`))
	}))
	defer srv.Close()

	sc := newSidecar(func(k string) string {
		if k == envServiceInferURL {
			return srv.URL + "/"
		}
		return ""
	}, srv.Client())
	resp := invokeOne(t, sc, `{"jsonrpc":"2.0","id":7,"method":"mistral.status"}`)
	if resp.Error != nil {
		t.Fatalf("unexpected error: %+v", resp.Error)
	}
	if string(resp.ID) != "7" {
		t.Fatalf("id = %s, want 7", resp.ID)
	}
	raw, _ := json.Marshal(resp.Result)
	var res statusResult
	if err := json.Unmarshal(raw, &res); err != nil {
		t.Fatalf("decode result: %v", err)
	}
	if !res.Running {
		t.Fatalf("expected running=true, got %+v", res)
	}
	if res.URL != srv.URL {
		t.Fatalf("url = %q, want %q", res.URL, srv.URL)
	}
	healthMap, ok := res.Health.(map[string]any)
	if !ok || healthMap["service"] != "mistral" || healthMap["ok"] != true {
		t.Fatalf("unexpected health payload: %#v", res.Health)
	}
}

func TestMistralStatusUnhealthyAndUnreachable(t *testing.T) {
	t.Run("503 response", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"ok":false,"service":"mistral"}`))
		}))
		defer srv.Close()

		sc := newSidecar(func(k string) string {
			if k == envServiceInferURL {
				return srv.URL
			}
			return ""
		}, srv.Client())
		resp := invokeOne(t, sc, `{"jsonrpc":"2.0","id":"r2","method":"mistral.status"}`+"\n")
		if resp.Error != nil {
			t.Fatalf("unexpected error: %+v", resp.Error)
		}
		raw, _ := json.Marshal(resp.Result)
		var res statusResult
		if err := json.Unmarshal(raw, &res); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		if res.Running {
			t.Fatalf("expected running=false on 503, got %+v", res)
		}
		if res.ErrorCode != "healthz_non_ok" || res.Error != "healthz_non_ok" {
			t.Fatalf("error_code/error = %q/%q, want healthz_non_ok", res.ErrorCode, res.Error)
		}
		if gotStatus, _ := res.ErrorParams["status"].(float64); gotStatus != 503 {
			t.Fatalf("error_params.status = %v, want 503", res.ErrorParams["status"])
		}
		if res.Health == nil {
			t.Fatalf("expected health body to be preserved on 503")
		}
	})

	t.Run("invalid url", func(t *testing.T) {
		sc := newSidecar(func(k string) string {
			if k == envServiceInferURL {
				return "ftp://127.0.0.1:19820"
			}
			return ""
		}, nil)
		resp := invokeOne(t, sc, `{"jsonrpc":"2.0","id":"r3","method":"mistral.status"}`+"\n")
		raw, _ := json.Marshal(resp.Result)
		var res statusResult
		if err := json.Unmarshal(raw, &res); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		if res.Running || res.Error != "invalid_service_url" {
			t.Fatalf("unexpected result: %+v", res)
		}
	})
	t.Run("unreachable hides raw go error", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
		deadURL := srv.URL
		srv.Close()

		sc := newSidecar(func(k string) string {
			if k == envServiceInferURL {
				return deadURL
			}
			return ""
		}, nil)
		resp := invokeOne(t, sc, `{"jsonrpc":"2.0","id":"r4","method":"mistral.status"}`+"\n")
		raw, _ := json.Marshal(resp.Result)
		var res statusResult
		if err := json.Unmarshal(raw, &res); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		if res.Running || res.ErrorCode != "service_unreachable" || res.Error != "service_unreachable" {
			t.Fatalf("unexpected unreachable result: %+v", res)
		}
		if strings.Contains(string(raw), "context deadline exceeded") || strings.Contains(string(raw), `Get "http://`) {
			t.Fatalf("sidecar leaked raw Go HTTP error: %s", raw)
		}
	})

	t.Run("passes credentials_pending from healthz", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"service":"mistral","credentials_pending":"keychain_locked"}`))
		}))
		defer srv.Close()

		sc := newSidecar(func(k string) string {
			if k == envServiceInferURL {
				return srv.URL
			}
			return ""
		}, srv.Client())
		resp := invokeOne(t, sc, `{"jsonrpc":"2.0","id":"r5","method":"mistral.status"}`+"\n")
		raw, _ := json.Marshal(resp.Result)
		var res statusResult
		if err := json.Unmarshal(raw, &res); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		if !res.Running || res.CredentialsPending != "keychain_locked" {
			t.Fatalf("expected running=true and credentials_pending=keychain_locked, got %+v", res)
		}
	})
}

func TestProtocolErrors(t *testing.T) {
	sc := newSidecar(func(string) string { return "" }, nil)

	t.Run("parse error", func(t *testing.T) {
		resp := invokeOne(t, sc, "{bad-json\n")
		if resp.Error == nil || resp.Error.Code != codeParseError {
			t.Fatalf("expected parse error, got %+v", resp)
		}
	})
	t.Run("method not found", func(t *testing.T) {
		resp := invokeOne(t, sc, `{"jsonrpc":"2.0","id":"u1","method":"mistral.unknown"}`+"\n")
		if resp.Error == nil || resp.Error.Code != codeMethodNotFound {
			t.Fatalf("expected method not found, got %+v", resp)
		}
	})
	t.Run("bad jsonrpc version", func(t *testing.T) {
		resp := invokeOne(t, sc, `{"jsonrpc":"1.0","id":"v1","method":"mistral.status"}`+"\n")
		if resp.Error == nil || resp.Error.Code != codeInvalidRequest {
			t.Fatalf("expected invalid request, got %+v", resp)
		}
	})
}
