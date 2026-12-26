package app

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestT3PowerToolsPairingValidationAndPresence(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	// 1. /healthz exposes api_version & min_client_api_version.
	hz := httptest.NewRecorder()
	rHZ := httptest.NewRequest("GET", "http://127.0.0.1:19820/healthz", nil)
	rHZ.Host = "127.0.0.1:19820"
	h.ServeHTTP(hz, rHZ)
	var hzOut map[string]any
	_ = json.Unmarshal(hz.Body.Bytes(), &hzOut)
	if hzOut["api_version"] != float64(1) || hzOut["min_client_api_version"] != float64(1) {
		t.Fatalf("expected api_version=1 & min_client_api_version=1 in /healthz, got %+v", hzOut)
	}

	// 2. t3_powertools pairing with Origin MUST be rejected.
	badOrigin := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/pair/request", strings.NewReader(`{"client_type":"t3_powertools","client_id":"t3-client-01"}`))
	badOrigin.Host = "127.0.0.1:19820"
	badOrigin.Header.Set("Origin", "http://127.0.0.1:19820")
	wBadOrigin := httptest.NewRecorder()
	h.ServeHTTP(wBadOrigin, badOrigin)
	if wBadOrigin.Code != 403 {
		t.Fatalf("expected 403 when t3_powertools sends Origin, got %d %s", wBadOrigin.Code, wBadOrigin.Body.String())
	}

	// 3. t3_powertools with dirty client_id MUST be rejected.
	for _, cid := range []string{"short", "UPPER_CASE", "bad id!!", strings.Repeat("a", 65)} {
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/pair/request", strings.NewReader(`{"client_type":"t3_powertools","client_id":"`+cid+`"}`))
		req.Host = "127.0.0.1:19820"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != 400 {
			t.Fatalf("expected 400 for dirty client_id %q, got %d %s", cid, w.Code, w.Body.String())
		}
	}

	// 4. Valid t3_powertools pair request (no Origin) -> pending, poll gives NO token until approved.
	okReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/pair/request", strings.NewReader(`{"client_type":"t3_powertools","client_id":"t3-client-alpha","client_label":"T3 PowerTools","version":"1.2.3"}`))
	okReq.Host = "127.0.0.1:19820"
	wOK := httptest.NewRecorder()
	h.ServeHTTP(wOK, okReq)
	if wOK.Code != 200 {
		t.Fatalf("expected 200 for valid t3_powertools pair request, got %d %s", wOK.Code, wOK.Body.String())
	}
	var ticket struct {
		RequestID string `json:"request_id"`
		Code      string `json:"code"`
	}
	_ = json.Unmarshal(wOK.Body.Bytes(), &ticket)

	pollPending := httptest.NewRecorder()
	rPoll := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/extension/pair/poll?request_id="+ticket.RequestID, nil)
	rPoll.Host = "127.0.0.1:19820"
	h.ServeHTTP(pollPending, rPoll)
	var pOut map[string]any
	_ = json.Unmarshal(pollPending.Body.Bytes(), &pOut)
	if pOut["status"] != "pending" || pOut["token"] != nil {
		t.Fatalf("unapproved poll must not issue token, got %+v", pOut)
	}

	// Approve ticket and poll token.
	appRec := doAdminJSON(t, a, "POST", "/api/v1/extension/pair/approve", map[string]any{"request_id": ticket.RequestID})
	if appRec.Code != 200 {
		t.Fatalf("approve failed: %d %s", appRec.Code, appRec.Body.String())
	}
	pollApproved := httptest.NewRecorder()
	h.ServeHTTP(pollApproved, rPoll)
	_ = json.Unmarshal(pollApproved.Body.Bytes(), &pOut)
	t3Token, _ := pOut["token"].(string)
	if pOut["status"] != "approved" || t3Token == "" {
		t.Fatalf("expected approved token, got %+v", pOut)
	}

	// Also pair a browser_extension to verify presence is tracked separately per client.
	extReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/pair/request", strings.NewReader(`{"version":"0.2.0"}`))
	extReq.Host = "127.0.0.1:19820"
	extReq.Header.Set("Origin", "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm")
	wExt := httptest.NewRecorder()
	h.ServeHTTP(wExt, extReq)
	var extTicket struct {
		RequestID string `json:"request_id"`
	}
	_ = json.Unmarshal(wExt.Body.Bytes(), &extTicket)
	_ = doAdminJSON(t, a, "POST", "/api/v1/extension/pair/approve", map[string]any{"request_id": extTicket.RequestID})

	// Heartbeat from t3_powertools reports api_version, min_client_api_version, routes, and updates only t3's version!
	hbReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/heartbeat", strings.NewReader(`{"version":"9.9.9"}`))
	hbReq.Host = "127.0.0.1:19820"
	hbReq.Header.Set("Authorization", "Bearer "+t3Token)
	hbW := httptest.NewRecorder()
	h.ServeHTTP(hbW, hbReq)
	if hbW.Code != 200 {
		t.Fatalf("t3 heartbeat failed: %d %s", hbW.Code, hbW.Body.String())
	}
	var hbOut map[string]any
	_ = json.Unmarshal(hbW.Body.Bytes(), &hbOut)
	if hbOut["api_version"] != float64(1) || hbOut["min_client_api_version"] != float64(1) || hbOut["routes"] == nil {
		t.Fatalf("heartbeat missing api_version/routes: %+v", hbOut)
	}

	snap := a.extensionStatusSnapshot()
	grants := snap["grants"].([]map[string]any)
	if len(grants) != 2 {
		t.Fatalf("expected 2 grants, got %d", len(grants))
	}
	var t3Ver, extVer string
	for _, g := range grants {
		if g["client_type"] == clientTypeT3PowerTools {
			t3Ver, _ = g["client_version"].(string)
		} else if g["client_type"] == clientTypeBrowserExtension {
			extVer, _ = g["client_version"].(string)
		}
	}
	if t3Ver != "9.9.9" || extVer != "0.2.0" {
		t.Fatalf("presence leaked across clients: t3Ver=%q extVer=%q", t3Ver, extVer)
	}

	// Admin-only routes must reject t3 token.
	chRec := httptest.NewRecorder()
	rCh := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/channels", nil)
	rCh.Host = "127.0.0.1:19820"
	rCh.Header.Set("Authorization", "Bearer "+t3Token)
	h.ServeHTTP(chRec, rCh)
	if chRec.Code != 403 {
		t.Fatalf("t3 token must not access /api/v1/channels, got %d %s", chRec.Code, chRec.Body.String())
	}
}
