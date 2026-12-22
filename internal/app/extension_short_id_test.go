package app

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestShortExtensionIDApproveNoPanic(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	a.pairingMu.Lock()
	a.pendingPairings = map[string]*PairingTicket{
		"req-short": {
			RequestID:   "req-short",
			Code:        "123456",
			ExtensionID: "abc",
			Version:     "0.2.0",
			Status:      "pending",
			CreatedAt:   time.Now().UTC(),
			ExpiresAt:   time.Now().UTC().Add(5 * time.Minute),
		},
	}
	a.pairingMu.Unlock()

	req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/pair/approve", strings.NewReader(`{"request_id":"req-short"}`))
	req.Host = "127.0.0.1:19820"
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	a.Handler().ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("expected 200 approving short extension id, got %d: %s", w.Code, w.Body.String())
	}
}
