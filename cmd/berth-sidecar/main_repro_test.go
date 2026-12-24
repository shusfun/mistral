package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReproRejectsNonLoopbackAndRedirect(t *testing.T) {
	badURLs := []string{
		"http://example.com:19820",
		"http://192.168.1.10:19820",
		"http://127.0.0.1.evil.com:19820",
		"http://user:pass@127.0.0.1:19820",
	}
	for _, bad := range badURLs {
		t.Run("reject_"+bad, func(t *testing.T) {
			sc := newSidecar(func(k string) string {
				if k == envServiceInferURL {
					return bad
				}
				return ""
			}, nil)
			resp := invokeOne(t, sc, `{"jsonrpc":"2.0","id":"l1","method":"mistral.status"}`+"\n")
			if resp.Error != nil {
				t.Fatalf("unexpected rpc error: %+v", resp.Error)
			}
			raw, _ := json.Marshal(resp.Result)
			var res statusResult
			if err := json.Unmarshal(raw, &res); err != nil {
				t.Fatalf("decode: %v", err)
			}
			if res.Running || res.Error != "invalid_service_url" {
				t.Fatalf("expected invalid_service_url for %q, got %+v", bad, res)
			}
		})
	}

	t.Run("does_not_follow_redirect", func(t *testing.T) {
		targetHit := false
		external := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			targetHit = true
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true,"service":"mistral"}`))
		}))
		defer external.Close()

		redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, external.URL+"/healthz", http.StatusFound)
		}))
		defer redirector.Close()

		sc := newSidecar(func(k string) string {
			if k == envServiceInferURL {
				return redirector.URL
			}
			return ""
		}, nil)
		resp := invokeOne(t, sc, `{"jsonrpc":"2.0","id":"l2","method":"mistral.status"}`+"\n")
		raw, _ := json.Marshal(resp.Result)
		var res statusResult
		if err := json.Unmarshal(raw, &res); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if targetHit {
			t.Fatal("sidecar followed HTTP redirect to another endpoint")
		}
		if res.Running || !strings.HasPrefix(res.Error, "healthz_status_30") {
			t.Fatalf("expected redirect rejection, got %+v", res)
		}
	})
}

func TestReproOpenManageMethodExists(t *testing.T) {
	sc := newSidecar(func(string) string { return "" }, nil)
	resp := invokeOne(t, sc, `{"jsonrpc":"2.0","id":"om1","method":"mistral.open_manage","params":{}}`+"\n")
	if resp.Error != nil {
		t.Fatalf("expected mistral.open_manage to be registered, got RPC error: %+v", resp.Error)
	}
	raw, _ := json.Marshal(resp.Result)
	var res openManageResult
	if err := json.Unmarshal(raw, &res); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if res.OK || res.Error != "service_not_running" {
		t.Fatalf("expected service_not_running when env empty, got %+v", res)
	}
}

func TestOpenManageExchangesBootstrapKey(t *testing.T) {
	dir := t.TempDir()
	secret := strings.Repeat("a", 64)
	if err := os.WriteFile(filepath.Join(dir, pluginBootstrapKeyFile), []byte(secret+"\n"), 0600); err != nil {
		t.Fatalf("write key: %v", err)
	}
	code := strings.Repeat("b", 64)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/session/code" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get(pluginBootstrapKeyHeader) != secret {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"code": code,
			"path": "/manage/#exchange=" + code,
		})
	}))
	defer srv.Close()

	sc := newSidecar(func(k string) string {
		if k == envServiceInferURL {
			return srv.URL
		}
		return ""
	}, srv.Client())
	sc.dataDir = dir

	resp := invokeOne(t, sc, `{"jsonrpc":"2.0","id":"om2","method":"mistral.open_manage"}`+"\n")
	if resp.Error != nil {
		t.Fatalf("unexpected RPC error: %+v", resp.Error)
	}
	raw, _ := json.Marshal(resp.Result)
	var res openManageResult
	if err := json.Unmarshal(raw, &res); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !res.OK || res.Path != "/manage/#exchange="+code {
		t.Fatalf("unexpected open_manage result: %+v", res)
	}
	if strings.Contains(string(raw), secret) {
		t.Fatal("bootstrap key must never appear in sidecar response")
	}
}
