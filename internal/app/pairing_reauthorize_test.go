package app

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

// 同一 (client_type, client_id) 已有授权时仍走人工确认，但待审批单要标出「重新授权」；
// 首次申请不标。批准后旧授权被替换，列表不累积。
func TestPairingReauthorizeFlagFirstVsExistingGrant(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	const cid = "t3pt-0123456789abcdef"
	request := func(clientID string) (string, map[string]any) {
		t.Helper()
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
			strings.NewReader(`{"client_type":"t3_powertools","client_id":"`+clientID+`","client_label":"T3 PowerTools"}`))
		req.Host = "127.0.0.1:19820"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != 200 {
			t.Fatalf("pair request failed: %d %s", w.Code, w.Body.String())
		}
		var out map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		if _, leaked := out["reauthorize"]; leaked {
			t.Fatalf("unauthenticated pair/request must not reveal grant state: %v", out)
		}
		return out["request_id"].(string), out
	}
	pendingFlag := func(requestID string) bool {
		t.Helper()
		tk, ok := a.PendingPairing(requestID)
		if !ok {
			t.Fatalf("pending ticket %s not found", requestID)
		}
		rec := doAdminJSON(t, a, "GET", "/api/v1/status", nil)
		var st struct {
			Extension struct {
				Pending []PairingTicket `json:"pending_pairings"`
			} `json:"extension"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
			t.Fatalf("decode status: %v %s", err, rec.Body.String())
		}
		for _, p := range st.Extension.Pending {
			if p.RequestID == requestID {
				if p.Reauthorize != tk.Reauthorize {
					t.Fatalf("status reauthorize=%v disagrees with PendingPairing=%v", p.Reauthorize, tk.Reauthorize)
				}
				return p.Reauthorize
			}
		}
		t.Fatalf("request %s missing from admin pending_pairings: %s", requestID, rec.Body.String())
		return false
	}
	grantCount := func(clientID string) int {
		a.mu.Lock()
		defer a.mu.Unlock()
		n := 0
		for _, g := range a.config.ClientTokens {
			if g.ClientType == clientTypeT3PowerTools && g.ClientID == clientID {
				n++
			}
		}
		return n
	}
	approve := func(requestID string) {
		t.Helper()
		if rec := doAdminJSON(t, a, "POST", "/api/v1/extension/pair/approve", map[string]any{"request_id": requestID}); rec.Code != 200 {
			t.Fatalf("approve failed: %d %s", rec.Code, rec.Body.String())
		}
	}
	poll := func(requestID string) map[string]any {
		t.Helper()
		req := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/extension/pair/poll?request_id="+requestID, nil)
		req.Host = "127.0.0.1:19820"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		var out map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return out
	}

	// 1. 首次申请：不是重新授权。
	req1, _ := request(cid)
	if pendingFlag(req1) {
		t.Fatal("first-time pairing must not be flagged as reauthorize")
	}
	approve(req1)
	firstTok, _ := poll(req1)["token"].(string)
	if firstTok == "" || grantCount(cid) != 1 {
		t.Fatalf("first approval should issue a token and one grant, tok=%q grants=%d", firstTok, grantCount(cid))
	}

	// 2. 已授权后同 id 再申请：标为重新授权，仍是 pending，不凭 id 免确认发 token。
	req2, out2 := request(cid)
	if out2["status"] != "pending" {
		t.Fatalf("re-request for granted id must stay pending, got %v", out2)
	}
	if !pendingFlag(req2) {
		t.Fatal("re-request for an already granted client must be flagged as reauthorize")
	}
	if p := poll(req2); p["status"] != "pending" || p["token"] != nil {
		t.Fatalf("reauthorize request must not issue token before approval, got %v", p)
	}

	// 3. 其它 id 不受影响。
	reqOther, _ := request("t3pt-fedcba9876543210")
	if pendingFlag(reqOther) {
		t.Fatal("a different client_id must not be flagged as reauthorize")
	}

	// 4. 批准重新授权：替换旧授权，仍只一条，新旧 token 不同。
	approve(req2)
	secondTok, _ := poll(req2)["token"].(string)
	if secondTok == "" || secondTok == firstTok {
		t.Fatalf("reauthorize should issue a new token, first=%q second=%q", firstTok, secondTok)
	}
	if n := grantCount(cid); n != 1 {
		t.Fatalf("reauthorize must replace the old grant, got %d grants", n)
	}
}
