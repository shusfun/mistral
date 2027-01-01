package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type fakeDesktopShowRoute struct {
	shows     int
	lastRoute string
}

func (f *fakeDesktopShowRoute) Ready() bool                                         { return true }
func (f *fakeDesktopShowRoute) Show()                                               { f.shows++ }
func (f *fakeDesktopShowRoute) ShowRoute(route string)                              { f.shows++; f.lastRoute = route }
func (f *fakeDesktopShowRoute) RefreshMenus()                                       {}
func (f *fakeDesktopShowRoute) CheckUpdate(context.Context) (any, error)            { return nil, nil }
func (f *fakeDesktopShowRoute) InstallUpdate(context.Context, string, string) error { return nil }

func TestStrictOriginAndHostAndCORS(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	// Malformed origins (userinfo, path, query, fragment, trailing slash) must be rejected with 403.
	badOrigins := []string{
		"http://user@127.0.0.1:19820",
		"http://127.0.0.1:19820/path",
		"http://127.0.0.1:19820?q=1",
		"http://127.0.0.1:19820#frag",
		"http://127.0.0.1:19820/",
		"chrome-extension://user@epficbaecbjclndbkkkdoliihpnbdejm",
		"chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm/popup.html",
		"chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm?foo=bar",
		"chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm#hash",
		"chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm/",
	}
	for _, orig := range badOrigins {
		w := doReq(h, "GET", "http://127.0.0.1:19820/healthz", "", map[string]string{
			"Origin": orig,
		})
		if w.Code != 403 {
			t.Fatalf("bad Origin %q must return 403, got %d %s", orig, w.Code, w.Body.String())
		}
		if acao := w.Header().Get("Access-Control-Allow-Origin"); acao != "" {
			t.Fatalf("bad Origin %q must not be reflected in ACAO, got %q", orig, acao)
		}
	}

	// Cookie CSRF check must reject malformed Origin.
	csrfReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/settings", strings.NewReader(`{"theme":"dark"}`))
	csrfReq.Host = "127.0.0.1:19820"
	csrfReq.AddCookie(&http.Cookie{Name: "mistral_session", Value: a.token()})
	csrfReq.Header.Set("Origin", "http://user@127.0.0.1:19820/evil")
	csrfW := httptest.NewRecorder()
	h.ServeHTTP(csrfW, csrfReq)
	if csrfW.Code != 403 && csrfW.Code != 401 {
		t.Fatalf("malformed Origin on cookie CSRF request must be rejected, got %d", csrfW.Code)
	}

	// Admin-only endpoint GET /api/v1/token MUST NOT emit extension CORS headers.
	tokW := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/token", "", map[string]string{
		"Origin":        "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm",
		"Authorization": "Bearer " + a.token(),
	})
	if acao := tokW.Header().Get("Access-Control-Allow-Origin"); acao != "" {
		t.Fatalf("GET /api/v1/token must not emit extension CORS headers, got ACAO=%q", acao)
	}

	// Host check must be case-insensitive and allow trailing dot.
	for _, host := range []string{"LOCALHOST:19820", "localhost.:19820", "LocalHost.:19820"} {
		r := httptest.NewRequest("GET", "http://127.0.0.1:19820/healthz", nil)
		r.Host = host
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("Host %q must be accepted, got %d %s", host, w.Code, w.Body.String())
		}
	}
}

func TestRouteProxyChatCompletionsMethodOnlyPost(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	w := doReq(a.Handler(), "GET", "http://127.0.0.1:19820/v1/chat/completions", "", map[string]string{
		"Authorization": "Bearer " + a.token(),
	})
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET /v1/chat/completions want 405, got %d %s", w.Code, w.Body.String())
	}
}
