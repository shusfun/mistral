package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSidecarRejectsNonLoopbackAndRedirects(t *testing.T) {
	sc := newSidecar(func(k string) string {
		if k == envServiceInferURL {
			return "http://example.com:19820"
		}
		return ""
	}, nil)
	res := runRPC(t, sc, `{"jsonrpc":"2.0","id":1,"method":"mistral.status"}`+"\n")
	raw, _ := json.Marshal(res[0].Result)
	var st statusResult
	_ = json.Unmarshal(raw, &st)
	if st.Running || st.ErrorCode != "invalid_service_url" {
		t.Fatalf("expected invalid_service_url, got %+v", st)
	}

	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://127.0.0.1:9999/nope", http.StatusFound)
	}))
	defer redirSrv.Close()

	sc2 := newSidecar(func(k string) string {
		if k == envServiceInferURL {
			return redirSrv.URL
		}
		return ""
	}, redirSrv.Client())
	res2 := runRPC(t, sc2, `{"jsonrpc":"2.0","id":2,"method":"mistral.status"}`+"\n")
	raw2, _ := json.Marshal(res2[0].Result)
	var st2 statusResult
	_ = json.Unmarshal(raw2, &st2)
	if st2.Running || st2.ErrorCode != "healthz_non_ok" {
		t.Fatalf("expected redirect treated as healthz_non_ok, got %+v", st2)
	}
}

func TestSidecarForwardingRoutesAuthQueryPathAndBody(t *testing.T) {
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer secret-tok" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"invalid_token"}`))
			return
		}
		if r.Header.Get("X-Mistral-UI") != "1" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		body, _ := io.ReadAll(r.Body)
		seen = append(seen, r.Method+" "+r.URL.RequestURI()+" "+strings.TrimSpace(string(body)))
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/stats":
			_, _ = w.Write([]byte(`{"window":"` + r.URL.Query().Get("window") + `","total_segments":12}`))
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/clients/c-1":
			_, _ = w.Write([]byte(`{"id":"c-1","display_name":"Chrome"}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/clients/c-1":
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/runtime/restart":
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/settings":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":"plugin_managed_lifecycle"}`))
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
	sc.tokenLoader = func(string) (string, error) { return "secret-tok", nil }

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"mistral.stats","params":{"window":"today"}}`,
		`{"jsonrpc":"2.0","id":2,"method":"mistral.clients.update","params":{"id":"c-1","display_name":"Chrome"}}`,
		`{"jsonrpc":"2.0","id":3,"method":"mistral.clients.delete","params":{"id":"c-1"}}`,
		`{"jsonrpc":"2.0","id":4,"method":"mistral.runtime.control","params":{"action":"restart","id":"default"}}`,
		`{"jsonrpc":"2.0","id":5,"method":"mistral.settings.save","params":{"launch_at_login":true}}`,
		`{"jsonrpc":"2.0","id":6,"method":"mistral.runtime.control","params":{"action":"invalid"}}`,
	}, "\n") + "\n"

	res := runRPC(t, sc, input)
	if len(res) != 6 {
		t.Fatalf("expected 6 responses, got %d: %+v", len(res), res)
	}
	byID := map[string]rpcResponse{}
	for _, r := range res {
		byID[normalizeRequestID(r.ID)] = r
	}
	if byID["1"].Error != nil {
		t.Fatalf("stats failed: %+v", byID["1"].Error)
	}
	if byID["2"].Error != nil {
		t.Fatalf("clients.update failed: %+v", byID["2"].Error)
	}
	if byID["3"].Error != nil {
		t.Fatalf("clients.delete 204 failed: %+v", byID["3"].Error)
	}
	if byID["4"].Error != nil {
		t.Fatalf("runtime.control failed: %+v", byID["4"].Error)
	}
	if byID["5"].Error == nil || byID["5"].Error.Message != "plugin_managed_lifecycle" {
		t.Fatalf("expected structured upstream error, got %+v", byID["5"].Error)
	}
	if byID["6"].Error == nil || byID["6"].Error.Code != codeInvalidParams {
		t.Fatalf("expected invalid params for bad runtime action, got %+v", byID["6"].Error)
	}

	joined := strings.Join(seen, "\n")
	if !strings.Contains(joined, `GET /api/v1/stats?window=today`) {
		t.Fatalf("missing stats query forward: %s", joined)
	}
	if !strings.Contains(joined, `PATCH /api/v1/clients/c-1 {"display_name":"Chrome"}`) {
		t.Fatalf("missing stripped PATCH body: %s", joined)
	}
	if !strings.Contains(joined, `POST /api/v1/runtime/restart {"id":"default"}`) {
		t.Fatalf("missing stripped runtime action body: %s", joined)
	}
}

func TestSidecarCancelNotificationAbortsInFlightRequest(t *testing.T) {
	started := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
			return
		case <-time.After(5 * time.Second):
			_, _ = w.Write([]byte(`{"segments":[]}`))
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
	sc.tokenLoader = func(string) (string, error) { return "tok", nil }

	pr, pw := io.Pipe()
	var out bytes.Buffer
	done := make(chan error, 1)
	go func() {
		done <- sc.serve(pr, &out)
	}()

	_, _ = io.WriteString(pw, `{"jsonrpc":"2.0","id":"req-cancel-1","method":"mistral.translate","params":{"text":"hello"}}`+"\n")
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream translate request did not start")
	}
	_, _ = io.WriteString(pw, `{"jsonrpc":"2.0","method":"cancel","params":{"request_id":"req-cancel-1"}}`+"\n")
	_, _ = io.WriteString(pw, `{"jsonrpc":"2.0","method":"shutdown"}`+"\n")
	_ = pw.Close()

	if err := <-done; err != nil {
		t.Fatalf("serve failed: %v", err)
	}
	var resp rpcResponse
	if err := json.Unmarshal(bytes.TrimSpace(out.Bytes()), &resp); err != nil {
		t.Fatalf("unmarshal response %q: %v", out.String(), err)
	}
	if resp.Error == nil || resp.Error.Code != codeTimeoutOrCancelled {
		t.Fatalf("expected cancelled error code %d, got %+v", codeTimeoutOrCancelled, resp)
	}
}
