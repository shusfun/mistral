package app

import (
	"context"
	"encoding/json"
	"testing"
)

type fakePairingDesktop struct {
	shows     int
	pairReqs  []string
}

func (f *fakePairingDesktop) Ready() bool                                         { return true }
func (f *fakePairingDesktop) Show()                                               { f.shows++ }
func (f *fakePairingDesktop) RefreshMenus()                                       {}
func (f *fakePairingDesktop) CheckUpdate(context.Context) (any, error)            { return nil, nil }
func (f *fakePairingDesktop) InstallUpdate(context.Context, string, string) error { return nil }
func (f *fakePairingDesktop) PairingRequested(requestID string) {
	f.pairReqs = append(f.pairReqs, requestID)
}

func TestP1_PairingRequestedCallbackDedupAndBothTypes(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	// Without desktop attached (--no-open mode), request succeeds cleanly.
	noDesk := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"t3_powertools","client_id":"t3-nodesk-0001","version":"1.0.0"}`,
		map[string]string{"Content-Type": "application/json"})
	if noDesk.Code != 200 {
		t.Fatalf("pair request without desktop failed: %d %s", noDesk.Code, noDesk.Body.String())
	}

	d := &fakePairingDesktop{}
	a.AttachDesktop(d)

	// 1. New t3_powertools pending request calls PairingRequested exactly once and does not call Show directly.
	w1 := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"t3_powertools","client_id":"t3-client-p101","client_label":"T3 PowerTools","version":"1.4.2"}`,
		map[string]string{"Content-Type": "application/json"})
	if w1.Code != 200 {
		t.Fatalf("t3 pair request failed: %d %s", w1.Code, w1.Body.String())
	}
	var tk1 struct {
		RequestID string `json:"request_id"`
		Code      string `json:"code"`
	}
	if err := json.Unmarshal(w1.Body.Bytes(), &tk1); err != nil {
		t.Fatal(err)
	}
	if len(d.pairReqs) != 1 || d.pairReqs[0] != tk1.RequestID {
		t.Fatalf("expected PairingRequested([%s]), got %v", tk1.RequestID, d.pairReqs)
	}
	if d.shows != 0 {
		t.Fatalf("expected app not to call Show directly when PairingRequested is implemented, got %d", d.shows)
	}

	// Verify PendingPairing returns ticket details.
	got, ok := a.PendingPairing(tk1.RequestID)
	if !ok || got.ClientType != clientTypeT3PowerTools || got.Code != tk1.Code {
		t.Fatalf("PendingPairing(%s) mismatch: ok=%v got=%+v", tk1.RequestID, ok, got)
	}

	// 2. Duplicate request from same client_type+client_id does NOT trigger PairingRequested again.
	wDup := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"t3_powertools","client_id":"t3-client-p101","version":"1.4.3"}`,
		map[string]string{"Content-Type": "application/json"})
	if wDup.Code != 200 {
		t.Fatalf("duplicate t3 pair request failed: %d %s", wDup.Code, wDup.Body.String())
	}
	if len(d.pairReqs) != 1 {
		t.Fatalf("duplicate request must not re-invoke PairingRequested, got %v", d.pairReqs)
	}

	// 3. New browser_extension pending request also invokes PairingRequested once.
	extOrigin := "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm"
	wExt := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"browser_extension","version":"0.2.0"}`,
		map[string]string{"Origin": extOrigin, "Content-Type": "application/json"})
	if wExt.Code != 200 {
		t.Fatalf("extension pair request failed: %d %s", wExt.Code, wExt.Body.String())
	}
	var tkExt struct {
		RequestID string `json:"request_id"`
	}
	if err := json.Unmarshal(wExt.Body.Bytes(), &tkExt); err != nil {
		t.Fatal(err)
	}
	if len(d.pairReqs) != 2 || d.pairReqs[1] != tkExt.RequestID {
		t.Fatalf("expected second PairingRequested([%s]), got %v", tkExt.RequestID, d.pairReqs)
	}

	// Duplicate browser_extension request must not re-invoke.
	wExtDup := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"browser_extension","version":"0.2.1"}`,
		map[string]string{"Origin": extOrigin, "Content-Type": "application/json"})
	if wExtDup.Code != 200 {
		t.Fatalf("duplicate extension pair request failed: %d %s", wExtDup.Code, wExtDup.Body.String())
	}
	if len(d.pairReqs) != 2 {
		t.Fatalf("duplicate extension request must not re-invoke PairingRequested, got %v", d.pairReqs)
	}

	// 4. Invalid request must not invoke PairingRequested.
	wBad := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"t3_powertools","client_id":"bad"}`,
		map[string]string{"Content-Type": "application/json"})
	if wBad.Code != 400 {
		t.Fatalf("expected 400 invalid_client_id, got %d %s", wBad.Code, wBad.Body.String())
	}
	if len(d.pairReqs) != 2 {
		t.Fatalf("invalid request must not invoke PairingRequested, got %v", d.pairReqs)
	}
}
