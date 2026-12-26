package desktop

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/shusfun/mistral/internal/app"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
)

type fakeNotifier struct {
	allowed bool
	err     error
	sent    []notifications.NotificationOptions
}

func (f *fakeNotifier) CheckNotificationAuthorization() (bool, error) {
	return f.allowed, f.err
}

func (f *fakeNotifier) SendNotification(opts notifications.NotificationOptions) error {
	f.sent = append(f.sent, opts)
	return nil
}

func createTestPairing(t *testing.T, a *app.App, body string, origin string) string {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19820/api/v1/extension/pair/request", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	w := httptest.NewRecorder()
	a.Handler().ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("pair request failed: %d %s", w.Code, w.Body.String())
	}
	var out struct {
		RequestID string `json:"request_id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out.RequestID
}

func TestP1_FormatPairingNotificationBody(t *testing.T) {
	cases := []struct {
		clientType string
		code       string
		reauth     bool
		en         bool
		want       string
	}{
		{"t3_powertools", "123456", false, false, "T3 PowerTools 请求接入，核对码 123456"},
		{"t3_powertools", "123456", false, true, "T3 PowerTools requested to connect. Code 123456"},
		{"browser_extension", "654321", false, false, "浏览器扩展 请求接入，核对码 654321"},
		{"browser_extension", "654321", false, true, "Browser extension requested to connect. Code 654321"},
		{"t3_powertools", "123456", true, false, "T3 PowerTools 请求重新授权（批准后会替换旧 Token），核对码 123456"},
		{"t3_powertools", "123456", true, true, "T3 PowerTools requested reauthorization (approving replaces its old token). Code 123456"},
	}
	for _, tc := range cases {
		if got := formatPairingNotificationBody(tc.clientType, tc.code, tc.reauth, tc.en); got != tc.want {
			t.Fatalf("formatPairingNotificationBody(%q, %q, %v, %v) = %q, want %q", tc.clientType, tc.code, tc.reauth, tc.en, got, tc.want)
		}
	}
}

func TestP1_PairingRequestedDedupAndWindowBehavior(t *testing.T) {
	a, err := app.New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	fn := &fakeNotifier{allowed: true}
	var shownRoutes []string
	visible, minimised, focused := false, false, false
	s := &Service{
		manager:            a,
		pairingNotifier:    fn,
		notified:           map[string]bool{},
		notificationRoutes: map[string]string{},
		confirmations:      map[string]chan bool{},
		showRouteFn:        func(route string) { shownRoutes = append(shownRoutes, route) },
		windowStateFn:      func() (bool, bool, bool) { return visible, minimised, focused },
	}

	// 1. Hidden window: calls ShowRoute("connection") and sends notification once.
	reqID1 := createTestPairing(t, a, `{"client_type":"t3_powertools","client_id":"t3-desktop-001","version":"1.4.2"}`, "")
	tk1, ok := a.PendingPairing(reqID1)
	if !ok {
		t.Fatal("expected pending ticket 1")
	}
	s.PairingRequested(reqID1)
	s.PairingRequested(reqID1) // duplicate must be ignored
	if len(shownRoutes) != 1 || shownRoutes[0] != "connection" {
		t.Fatalf("expected ShowRoute([connection]) once, got %v", shownRoutes)
	}
	if len(fn.sent) != 1 {
		t.Fatalf("expected 1 notification, got %d", len(fn.sent))
	}
	if fn.sent[0].Title != "mistral" {
		t.Fatalf("expected title mistral, got %q", fn.sent[0].Title)
	}
	if want := formatPairingNotificationBody("t3_powertools", tk1.Code, false, false); fn.sent[0].Body != want {
		t.Fatalf("expected body %q, got %q", want, fn.sent[0].Body)
	}
	if gotRoute := s.routeForNotification(fn.sent[0].ID); gotRoute != "connection" {
		t.Fatalf("expected notification route connection, got %q", gotRoute)
	}

	// 2. Active confirm dialog: sends notification, does NOT steal focus with ShowRoute.
	s.confirmations["confirm-1"] = make(chan bool, 1)
	reqID2 := createTestPairing(t, a, `{"client_type":"browser_extension","version":"0.2.0"}`, "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm")
	s.PairingRequested(reqID2)
	delete(s.confirmations, "confirm-1")
	if len(shownRoutes) != 1 {
		t.Fatalf("must not ShowRoute while confirm dialog is active, got %v", shownRoutes)
	}
	if len(fn.sent) != 2 {
		t.Fatalf("expected notification even when confirm dialog active, got %d", len(fn.sent))
	}

	// 3. Visible and focused window (no confirm dialog): sends notification, does not yank route.
	visible, minimised, focused = true, false, true
	reqID3 := createTestPairing(t, a, `{"client_type":"t3_powertools","client_id":"t3-desktop-003","version":"1.4.2"}`, "")
	s.PairingRequested(reqID3)
	if len(shownRoutes) != 1 {
		t.Fatalf("must not forcibly ShowRoute when window is already visible & focused, got %v", shownRoutes)
	}
	if len(fn.sent) != 3 {
		t.Fatalf("expected 3rd notification, got %d", len(fn.sent))
	}

	// 4. Minimised window: restores via ShowRoute("connection").
	visible, minimised, focused = true, true, false
	reqID4 := createTestPairing(t, a, `{"client_type":"t3_powertools","client_id":"t3-desktop-004","version":"1.4.2"}`, "")
	s.PairingRequested(reqID4)
	if len(shownRoutes) != 2 || shownRoutes[1] != "connection" {
		t.Fatalf("expected ShowRoute for minimised window, got %v", shownRoutes)
	}
}
