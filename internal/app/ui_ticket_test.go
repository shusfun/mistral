package app

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestUITicketOneTimeExchangeAndScopedSession(t *testing.T) {
	a := fixtureApp(t)
	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	// 1. Direct unauthenticated GET /ui must stay blocked (401).
	resp, err := http.Get(srv.URL + "/ui")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated /ui, got %d", resp.StatusCode)
	}

	// 2. Issuing ticket when engine is stopped returns 503 runtime_stopped.
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/deployments/ui-ticket", bytes.NewBufferString(`{}`))
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when engine stopped, got %d", resp.StatusCode)
	}

	// 3. Attach a mock upstream engine that inspects forwarded headers.
	var sawAuthHeader, sawCookieHeader string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawAuthHeader = r.Header.Get("Authorization")
		sawCookieHeader = r.Header.Get("Cookie")
		switch r.URL.Path {
		case "/ui":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = io.WriteString(w, "<html>upstream ui ok</html>")
		case "/v1/chat/completions":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"chatcmpl-1","choices":[{"message":{"content":"ok"}}]}`)
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "asset:"+r.URL.Path)
		}
	}))
	defer upstream.Close()

	readyCh := make(chan struct{})
	close(readyCh)
	doneCh := make(chan struct{})
	a.mu.Lock()
	a.engine = &engineProcess{target: upstream.URL, modelID: a.config.Model, ready: readyCh, done: doneCh}
	a.state.State = "running"
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		a.engine = nil
		a.mu.Unlock()
	}()

	// 4. Admin issues one-time ticket; response must never contain long-lived admin token.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/api/v1/deployments/ui-ticket", bytes.NewBufferString(`{}`))
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 issuing ticket, got %d: %s", resp.StatusCode, string(body))
	}
	if strings.Contains(string(body), a.token()) {
		t.Fatalf("ticket response leaked long-lived admin token")
	}
	var ticketResp struct {
		Path         string `json:"path"`
		ExpiresAt    string `json:"expires_at"`
		DeploymentID string `json:"deployment_id"`
	}
	if err := json.Unmarshal(body, &ticketResp); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(ticketResp.Path, uiAuthExchangePath+"?ticket=") {
		t.Fatalf("unexpected ticket path: %q", ticketResp.Path)
	}

	// 5. Exchange ticket without following redirect: must return 303 /ui + HttpOnly SameSite=Strict cookie.
	noRedirect := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err = noRedirect.Get(srv.URL + ticketResp.Path)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusSeeOther {
		t.Fatalf("expected 303 on ticket exchange, got %d", resp.StatusCode)
	}
	if loc := resp.Header.Get("Location"); loc != "/ui" {
		t.Fatalf("expected redirect to /ui, got %q", loc)
	}
	if cc := resp.Header.Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Fatalf("expected Cache-Control: no-store, got %q", cc)
	}
	if rp := resp.Header.Get("Referrer-Policy"); rp != "no-referrer" {
		t.Fatalf("expected Referrer-Policy: no-referrer, got %q", rp)
	}
	var sessionCookie, instanceCookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == uiSessionCookieName {
			sessionCookie = c
		}
		if c.Name == "mistral_instance" {
			instanceCookie = c
		}
	}
	if sessionCookie == nil || !sessionCookie.HttpOnly || sessionCookie.SameSite != http.SameSiteStrictMode {
		t.Fatalf("invalid ui session cookie: %+v", sessionCookie)
	}
	if sessionCookie.Value == a.token() {
		t.Fatalf("ui session cookie must not equal admin token")
	}
	if instanceCookie == nil || !instanceCookie.HttpOnly || instanceCookie.SameSite != http.SameSiteStrictMode {
		t.Fatalf("invalid instance cookie: %+v", instanceCookie)
	}

	// 6. Replaying the same ticket must fail with 401.
	resp, err = noRedirect.Get(srv.URL + ticketResp.Path)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on ticket replay, got %d", resp.StatusCode)
	}

	// 7. Browser with session cookie can open /ui and upstream gets neither Cookie nor Authorization.
	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/ui", nil)
	req.AddCookie(sessionCookie)
	req.AddCookie(instanceCookie)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	uiBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(uiBody), "upstream ui ok") {
		t.Fatalf("expected 200 upstream ui, got %d %q", resp.StatusCode, string(uiBody))
	}
	if sawAuthHeader != "" || sawCookieHeader != "" {
		t.Fatalf("upstream received sensitive headers: auth=%q cookie=%q", sawAuthHeader, sawCookieHeader)
	}

	// 8. UI session cookie MUST NOT unlock admin /api/v1/* endpoints.
	for _, apiPath := range []string{"/api/v1/status", "/api/v1/token", "/api/v1/channels"} {
		req, _ = http.NewRequest(http.MethodGet, srv.URL+apiPath, nil)
		req.AddCookie(sessionCookie)
		resp, err = http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 for %s with ui session cookie, got %d", apiPath, resp.StatusCode)
		}
	}

	// 9. Cross-site POST without Origin/Sec-Fetch-Site is rejected, same-origin POST succeeds.
	postBody := `{"model":"upstream-model-alias","messages":[{"role":"user","content":"hi"}]}`
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(postBody))
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(sessionCookie)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for POST without Origin/Sec-Fetch-Site, got %d", resp.StatusCode)
	}

	parsedSrv, _ := url.Parse(srv.URL)
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(postBody))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", parsedSrv.Scheme+"://"+parsedSrv.Host)
	req.AddCookie(sessionCookie)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for same-origin POST with ui session cookie, got %d", resp.StatusCode)
	}

	// 10. Expired ticket fails.
	a.uiAuthMu.Lock()
	a.uiTickets["expired-tok"] = uiTicketEntry{deploymentID: a.config.Model, expiresAt: time.Now().Add(-time.Second)}
	a.uiAuthMu.Unlock()
	resp, err = noRedirect.Get(srv.URL + uiAuthExchangePath + "?ticket=expired-tok")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for expired ticket, got %d", resp.StatusCode)
	}

	// 11. Token rotation invalidates existing UI sessions.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/api/v1/token/rotate", bytes.NewBufferString(`{}`))
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 rotating token, got %d", resp.StatusCode)
	}

	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/ui", nil)
	req.AddCookie(sessionCookie)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after token rotation, got %d", resp.StatusCode)
	}
}
