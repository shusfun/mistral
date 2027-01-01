package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

func runRPC(t *testing.T, sc *sidecar, input string) []rpcResponse {
	t.Helper()
	var out bytes.Buffer
	if err := sc.serve(strings.NewReader(input), &out); err != nil {
		t.Fatalf("serve error: %v", err)
	}
	var res []rpcResponse
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var r rpcResponse
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatalf("unmarshal response %q: %v", line, err)
		}
		res = append(res, r)
	}
	return res
}

func TestSidecarStatusWithoutServiceEnv(t *testing.T) {
	sc := newSidecar(func(string) string { return "" }, nil)
	res := runRPC(t, sc, `{"jsonrpc":"2.0","id":1,"method":"mistral.status"}`+"\n")
	if len(res) != 1 || res[0].Error != nil {
		t.Fatalf("unexpected responses: %+v", res)
	}
	raw, _ := json.Marshal(res[0].Result)
	var st statusResult
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatal(err)
	}
	if st.Running || st.ErrorCode != "" {
		t.Fatalf("expected running=false with no error, got %+v", st)
	}
}

func TestSidecarStatusHealthyWithAuthedStatusAndExtensionDir(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/healthz":
			_, _ = w.Write([]byte(`{"ok":true,"version":"v0.2.14"}`))
		case "/api/v1/status":
			if r.Header.Get("Authorization") != "Bearer test-admin-tok" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"version":"v0.2.14","plugin_mode":true,"extension":{"directory":"C:/work/extension"}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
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
	sc.tokenLoader = func(string) (string, error) { return "test-admin-tok", nil }

	res := runRPC(t, sc, `{"jsonrpc":"2.0","id":"s1","method":"mistral.status"}`+"\n")
	if len(res) != 1 || res[0].Error != nil {
		t.Fatalf("unexpected responses: %+v", res)
	}
	raw, _ := json.Marshal(res[0].Result)
	var st statusResult
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatal(err)
	}
	if !st.Running || st.ExtensionDir != "C:/work/extension" || st.Status == nil {
		t.Fatalf("unexpected status result: %+v", st)
	}
}

func TestSidecarStatusCredentialsPending(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true,"credentials_pending":"migrating","reauth_required":true,"reauth_reason":"corrupt_secrets"}`))
	}))
	defer srv.Close()

	sc := newSidecar(func(k string) string {
		if k == envServiceInferURL {
			return srv.URL
		}
		return ""
	}, srv.Client())

	res := runRPC(t, sc, `{"jsonrpc":"2.0","id":2,"method":"mistral.status"}`+"\n")
	raw, _ := json.Marshal(res[0].Result)
	var st statusResult
	_ = json.Unmarshal(raw, &st)
	if !st.Running || st.CredentialsPending != "migrating" || !st.ReauthRequired || st.ReauthReason != "corrupt_secrets" {
		t.Fatalf("unexpected status: %+v", st)
	}
}

func TestSidecarStatusUnreachableDoesNotLeakRawGoError(t *testing.T) {
	sc := newSidecar(func(k string) string {
		if k == envServiceInferURL {
			return "http://127.0.0.1:1"
		}
		return ""
	}, nil)
	res := runRPC(t, sc, `{"jsonrpc":"2.0","id":3,"method":"mistral.status"}`+"\n")
	raw, _ := json.Marshal(res[0].Result)
	var st statusResult
	_ = json.Unmarshal(raw, &st)
	if st.Running || st.ErrorCode != "service_unreachable" || strings.Contains(st.Error, "dial tcp") {
		t.Fatalf("unexpected unreachable status: %+v", st)
	}
}

func TestSidecarProtocolErrorsAndNotifications(t *testing.T) {
	sc := newSidecar(func(string) string { return "" }, nil)
	input := strings.Join([]string{
		`not json`,
		`{"jsonrpc":"1.0","id":1,"method":"mistral.status"}`,
		`{"jsonrpc":"2.0","id":2,"method":"mistral.open_manage"}`,
		`{"jsonrpc":"2.0","method":"unknown_notification"}`,
		`{"jsonrpc":"2.0","method":"shutdown"}`,
	}, "\n") + "\n"

	res := runRPC(t, sc, input)
	if len(res) != 3 {
		t.Fatalf("expected 3 responses (notifications silent), got %d: %+v", len(res), res)
	}
	if res[0].Error == nil || res[0].Error.Code != codeParseError {
		t.Fatalf("expected parse error, got %+v", res[0])
	}
	if res[1].Error == nil || res[1].Error.Code != codeInvalidRequest {
		t.Fatalf("expected invalid request, got %+v", res[1])
	}
	if res[2].Error == nil || res[2].Error.Code != codeMethodNotFound {
		t.Fatalf("expected removed mistral.open_manage to return method not found, got %+v", res[2])
	}
}

func TestSidecarRoutesMatchBerthPluginManifest(t *testing.T) {
	manifestPath := filepath.Join("..", "..", "berth", "berth-plugin.json")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	var m struct {
		Sidecar struct {
			Methods []string `json:"methods"`
		} `json:"sidecar"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("parse manifest: %v", err)
	}
	manifestMethods := append([]string(nil), m.Sidecar.Methods...)
	sort.Strings(manifestMethods)

	sidecarMethods := make([]string, 0, len(rpcRoutes)+1)
	sidecarMethods = append(sidecarMethods, "mistral.status")
	for name := range rpcRoutes {
		sidecarMethods = append(sidecarMethods, name)
	}
	sort.Strings(sidecarMethods)

	if strings.Join(manifestMethods, ",") != strings.Join(sidecarMethods, ",") {
		t.Fatalf("manifest sidecar.methods mismatch:\nmanifest: %v\nsidecar:  %v", manifestMethods, sidecarMethods)
	}
}
