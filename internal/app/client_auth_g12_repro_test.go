package app

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/shusfun/mistral/internal/safefs"
)

type alwaysErrReader struct{}

func (alwaysErrReader) Read([]byte) (int, error) {
	return 0, errors.New("injected_rand_failure")
}

func TestG12PairRequestRandomFailureReturns500(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	origReader := rand.Reader
	rand.Reader = alwaysErrReader{}
	t.Cleanup(func() { rand.Reader = origReader })

	r := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		strings.NewReader(`{"client_type":"t3_powertools","client_id":"t3-rand-fail-01","version":"1.0.0"}`))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.extensionPairRequest(w, r)

	if w.Code != 500 {
		t.Fatalf("expected 500 on rand failure, got %d %s", w.Code, w.Body.String())
	}
	a.pairingMu.Lock()
	pendingCount := len(a.pendingPairings)
	a.pairingMu.Unlock()
	if pendingCount != 0 {
		t.Fatalf("expected 0 pending pairings on rand failure, got %d", pendingCount)
	}
}

func TestG12ApproveWriteFailureKeepsPending(t *testing.T) {
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	reqW := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"t3_powertools","client_id":"t3-write-fail-01","version":"1.0.0"}`,
		map[string]string{"Content-Type": "application/json"})
	if reqW.Code != 200 {
		t.Fatalf("pair request failed: %d %s", reqW.Code, reqW.Body.String())
	}
	var tk struct {
		RequestID string `json:"request_id"`
	}
	if err := json.Unmarshal(reqW.Body.Bytes(), &tk); err != nil || tk.RequestID == "" {
		t.Fatalf("invalid pair request response: %s", reqW.Body.String())
	}

	// Cause write failure for both baseline (secrets.json/state.json) and final state (authStore).
	if a.authStore != nil {
		_ = a.authStore.Close()
	}
	for _, name := range []string{secretsFileName, "state.json"} {
		p := filepath.Join(dir, name)
		_ = safefs.Remove(p)
		if err := os.Mkdir(p, 0700); err != nil {
			t.Fatalf("replace %s with dir: %v", name, err)
		}
	}

	approveW := doAdminJSON(t, a, "POST", "/api/v1/extension/pair/approve", map[string]any{
		"request_id": tk.RequestID,
	})
	if approveW.Code != 500 {
		t.Fatalf("expected 500 when write fails, got %d %s", approveW.Code, approveW.Body.String())
	}

	pollW := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/extension/pair/poll?request_id="+tk.RequestID, "", nil)
	if pollW.Code != 200 {
		t.Fatalf("poll failed: %d %s", pollW.Code, pollW.Body.String())
	}
	var pollResp struct {
		Status string `json:"status"`
		Token  string `json:"token"`
	}
	if err := json.Unmarshal(pollW.Body.Bytes(), &pollResp); err != nil {
		t.Fatalf("unmarshal poll response: %v", err)
	}
	if pollResp.Status == "approved" || pollResp.Token != "" {
		t.Fatalf("poll after failed approve must remain non-approved with empty token, got %+v", pollResp)
	}
}
