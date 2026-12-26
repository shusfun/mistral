package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/auth"
)

var expectedClientViewKeys = []string{
	"id",
	"client_type",
	"client_id",
	"display_name",
	"label",
	"client_version",
	"token_hint",
	"scopes",
	"approved_exe",
	"approved_signer",
	"approved_signer_valid",
	"approved_parent",
	"first_authorized_at",
	"last_reauthorized_at",
	"reauthorize_count",
	"last_used_at",
	"last_used_exe",
	"expires_policy",
	"expires_at",
	"status",
	"ended_at",
	"end_reason",
	"online",
	"migrated",
}

func newClientAdminTestApp(t *testing.T) (*App, *http.ServeMux) {
	t.Helper()
	a, err := New("127.0.0.1:19820", t.TempDir())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(a.Close)
	if a.authStore == nil {
		st, err := auth.Open(t.TempDir(), auth.Options{})
		if err != nil {
			t.Fatalf("auth.Open: %v", err)
		}
		a.authStore = st
		t.Cleanup(func() { _ = st.Close() })
	}
	mux := http.NewServeMux()
	a.registerClientAdminRoutes(mux)
	return a, mux
}

func doClientAdminRequest(t *testing.T, mux *http.ServeMux, method, target, bearer, body string) *httptest.ResponseRecorder {
	t.Helper()
	var req *http.Request
	if body != "" {
		req = httptest.NewRequest(method, target, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
	} else {
		req = httptest.NewRequest(method, target, nil)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func assertErrorCode(t *testing.T, rec *httptest.ResponseRecorder, wantStatus int, wantCode string) {
	t.Helper()
	if rec.Code != wantStatus {
		t.Fatalf("status = %d, want %d; body = %s", rec.Code, wantStatus, rec.Body.String())
	}
	var payload struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode error json: %v; body = %s", err, rec.Body.String())
	}
	if payload.Error.Code != wantCode {
		t.Fatalf("error.code = %q, want %q; body = %s", payload.Error.Code, wantCode, rec.Body.String())
	}
}

func assertClientViewKeysExact(t *testing.T, m map[string]any) {
	t.Helper()
	if len(m) != len(expectedClientViewKeys) {
		t.Fatalf("client view key count = %d, want %d; got keys from %v", len(m), len(expectedClientViewKeys), m)
	}
	for _, k := range expectedClientViewKeys {
		if _, ok := m[k]; !ok {
			t.Fatalf("client view missing key %q in %v", k, m)
		}
	}
}

func issueTestGrant(t *testing.T, a *App, req auth.IssueRequest) (string, auth.Grant) {
	t.Helper()
	tok, g, err := a.clientAuth().Issue(req)
	if err != nil {
		t.Fatalf("Issue(%+v): %v", req, err)
	}
	return tok, g
}

func TestClientAdminList(t *testing.T) {
	a, mux := newClientAdminTestApp(t)
	tok1, _ := issueTestGrant(t, a, auth.IssueRequest{
		ClientType:    auth.ClientTypeBrowserExtension,
		ClientID:      "ext-1",
		Label:         "Ext 1",
		ClientVersion: "1.0.0",
	})
	tok2, _ := issueTestGrant(t, a, auth.IssueRequest{
		ClientType:    auth.ClientTypeT3PowerTools,
		ClientID:      "t3-1",
		Label:         "T3 1",
		ClientVersion: "2.0.0",
	})
	tok3, g3 := issueTestGrant(t, a, auth.IssueRequest{
		ClientType:    auth.ClientTypeT3PowerTools,
		ClientID:      "t3-2",
		Label:         "T3 2",
		ClientVersion: "2.1.0",
	})
	if _, err := a.clientAuth().Revoke(g3.ID, auth.EndUser); err != nil {
		t.Fatalf("Revoke: %v", err)
	}

	assertList := func(query string, wantCount int) []map[string]any {
		t.Helper()
		rec := doClientAdminRequest(t, mux, http.MethodGet, "/api/v1/clients"+query, a.token(), "")
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status = %d, body = %s", query, rec.Code, rec.Body.String())
		}
		raw := rec.Body.Bytes()
		for _, tok := range []string{tok1, tok2, tok3} {
			if bytes.Contains(raw, []byte(tok)) {
				t.Fatalf("response leaks plaintext token")
			}
		}
		if bytes.Contains(raw, []byte("token_hash")) {
			t.Fatalf("response leaks token_hash")
		}
		var payload struct {
			Clients []map[string]any `json:"clients"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if len(payload.Clients) != wantCount {
			t.Fatalf("GET %s count = %d, want %d", query, len(payload.Clients), wantCount)
		}
		for _, item := range payload.Clients {
			assertClientViewKeysExact(t, item)
			if _, ok := item["scopes"].([]any); !ok {
				t.Fatalf("scopes should be JSON array, got %T (%v)", item["scopes"], item["scopes"])
			}
		}
		return payload.Clients
	}

	assertList("", 2)
	assertList("?status=active", 2)
	ended := assertList("?status=ended", 1)
	if ended[0]["expires_at"] != nil {
		t.Fatalf("ended client expires_at = %v, want null", ended[0]["expires_at"])
	}
	if ended[0]["online"] != false {
		t.Fatalf("ended client online = %v, want false", ended[0]["online"])
	}
	assertList("?status=all", 3)

	badRec := doClientAdminRequest(t, mux, http.MethodGet, "/api/v1/clients?status=x", a.token(), "")
	assertErrorCode(t, badRec, http.StatusBadRequest, "invalid_request")
}

func TestClientAdminGet(t *testing.T) {
	a, mux := newClientAdminTestApp(t)
	signerValid := true
	_, g := issueTestGrant(t, a, auth.IssueRequest{
		ClientType:          auth.ClientTypeT3PowerTools,
		ClientID:            "t3-get",
		Label:               "T3 Get",
		ClientVersion:       "1.2.3",
		ApprovedExe:         `C:\bin\t3pt.exe`,
		ApprovedSigner:      "Acme Corp",
		ApprovedSignerValid: &signerValid,
		ApprovedParent:      "explorer.exe",
	})

	rec := doClientAdminRequest(t, mux, http.MethodGet, "/api/v1/clients/"+g.ID, a.token(), "")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var view map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	assertClientViewKeysExact(t, view)
	if view["id"] != g.ID {
		t.Fatalf("id = %v, want %s", view["id"], g.ID)
	}
	if view["approved_signer_valid"] != true {
		t.Fatalf("approved_signer_valid = %v, want true", view["approved_signer_valid"])
	}
	if view["first_authorized_at"] == nil {
		t.Fatalf("first_authorized_at should not be null")
	}
	if ts, ok := view["first_authorized_at"].(string); !ok {
		t.Fatalf("first_authorized_at type = %T, want string", view["first_authorized_at"])
	} else if _, err := time.Parse(time.RFC3339, ts); err != nil {
		t.Fatalf("first_authorized_at %q not RFC3339: %v", ts, err)
	}

	miss := doClientAdminRequest(t, mux, http.MethodGet, "/api/v1/clients/g_doesnotexist", a.token(), "")
	assertErrorCode(t, miss, http.StatusNotFound, "client_not_found")
}

func TestClientAdminPatch(t *testing.T) {
	a, mux := newClientAdminTestApp(t)
	_, g := issueTestGrant(t, a, auth.IssueRequest{
		ClientType: auth.ClientTypeBrowserExtension,
		ClientID:   "ext-patch",
		Label:      "Ext Patch",
	})

	rec := doClientAdminRequest(t, mux, http.MethodPatch, "/api/v1/clients/"+g.ID, a.token(), `{"display_name":"  我的浏览器  "}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH status = %d, body = %s", rec.Code, rec.Body.String())
	}
	getRec := doClientAdminRequest(t, mux, http.MethodGet, "/api/v1/clients/"+g.ID, a.token(), "")
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET status = %d, body = %s", getRec.Code, getRec.Body.String())
	}
	var view clientView
	if err := json.Unmarshal(getRec.Body.Bytes(), &view); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if view.DisplayName != "我的浏览器" {
		t.Fatalf("display_name = %q, want %q", view.DisplayName, "我的浏览器")
	}

	badPolicy := doClientAdminRequest(t, mux, http.MethodPatch, "/api/v1/clients/"+g.ID, a.token(), `{"expires_policy":"idle:7d"}`)
	assertErrorCode(t, badPolicy, http.StatusBadRequest, "invalid_policy")

	emptyBody := doClientAdminRequest(t, mux, http.MethodPatch, "/api/v1/clients/"+g.ID, a.token(), `{}`)
	assertErrorCode(t, emptyBody, http.StatusBadRequest, "invalid_request")

	tooLong := `{"display_name":"` + strings.Repeat("中", 121) + `"}`
	longRec := doClientAdminRequest(t, mux, http.MethodPatch, "/api/v1/clients/"+g.ID, a.token(), tooLong)
	assertErrorCode(t, longRec, http.StatusBadRequest, "invalid_request")

	miss := doClientAdminRequest(t, mux, http.MethodPatch, "/api/v1/clients/g_missing", a.token(), `{"display_name":"x"}`)
	assertErrorCode(t, miss, http.StatusNotFound, "client_not_found")
}

func TestClientAdminDelete(t *testing.T) {
	a, mux := newClientAdminTestApp(t)
	_, g := issueTestGrant(t, a, auth.IssueRequest{
		ClientType: auth.ClientTypeT3PowerTools,
		ClientID:   "t3-del",
		Label:      "T3 Del",
	})

	rec1 := doClientAdminRequest(t, mux, http.MethodDelete, "/api/v1/clients/"+g.ID, a.token(), "")
	if rec1.Code != http.StatusNoContent {
		t.Fatalf("first DELETE status = %d, want 204; body = %s", rec1.Code, rec1.Body.String())
	}
	got, ok := a.clientAuth().Get(g.ID)
	if !ok {
		t.Fatalf("grant missing after DELETE")
	}
	if got.Status != auth.StatusRevoked || got.EndReason != auth.EndUser {
		t.Fatalf("got status=%q reason=%q, want revoked/user", got.Status, got.EndReason)
	}

	// Idempotent delete returns 204.
	rec2 := doClientAdminRequest(t, mux, http.MethodDelete, "/api/v1/clients/"+g.ID, a.token(), "")
	if rec2.Code != http.StatusNoContent {
		t.Fatalf("second DELETE status = %d, want 204; body = %s", rec2.Code, rec2.Body.String())
	}

	miss := doClientAdminRequest(t, mux, http.MethodDelete, "/api/v1/clients/g_not_found", a.token(), "")
	assertErrorCode(t, miss, http.StatusNotFound, "client_not_found")
}

func TestClientAdminRevoke(t *testing.T) {
	a, mux := newClientAdminTestApp(t)
	_, gExt := issueTestGrant(t, a, auth.IssueRequest{
		ClientType: auth.ClientTypeBrowserExtension,
		ClientID:   "ext-r1",
		Label:      "Ext",
	})
	_, gT3a := issueTestGrant(t, a, auth.IssueRequest{
		ClientType: auth.ClientTypeT3PowerTools,
		ClientID:   "t3-r1",
		Label:      "T3 A",
	})
	_, gT3b := issueTestGrant(t, a, auth.IssueRequest{
		ClientType: auth.ClientTypeT3PowerTools,
		ClientID:   "t3-r2",
		Label:      "T3 B",
	})

	emptyRec := doClientAdminRequest(t, mux, http.MethodPost, "/api/v1/clients/revoke", a.token(), `{}`)
	assertErrorCode(t, emptyRec, http.StatusBadRequest, "invalid_request")

	byType := doClientAdminRequest(t, mux, http.MethodPost, "/api/v1/clients/revoke", a.token(), `{"client_type":"t3_powertools"}`)
	if byType.Code != http.StatusOK {
		t.Fatalf("revoke by type status = %d, body = %s", byType.Code, byType.Body.String())
	}
	var resp1 struct {
		Revoked int `json:"revoked"`
	}
	if err := json.Unmarshal(byType.Body.Bytes(), &resp1); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if resp1.Revoked != 2 {
		t.Fatalf("revoked = %d, want 2", resp1.Revoked)
	}
	for _, id := range []string{gT3a.ID, gT3b.ID} {
		g, _ := a.clientAuth().Get(id)
		if g.Status != auth.StatusRevoked || g.EndReason != auth.EndUser {
			t.Fatalf("grant %s status=%q reason=%q, want revoked/user", id, g.Status, g.EndReason)
		}
	}
	if g, _ := a.clientAuth().Get(gExt.ID); g.Status != auth.StatusActive {
		t.Fatalf("extension grant should still be active, got %q", g.Status)
	}

	allRec := doClientAdminRequest(t, mux, http.MethodPost, "/api/v1/clients/revoke", a.token(), `{"all":true}`)
	if allRec.Code != http.StatusOK {
		t.Fatalf("revoke all status = %d, body = %s", allRec.Code, allRec.Body.String())
	}
	var resp2 struct {
		Revoked int `json:"revoked"`
	}
	if err := json.Unmarshal(allRec.Body.Bytes(), &resp2); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if resp2.Revoked != 1 {
		t.Fatalf("revoke all count = %d, want 1", resp2.Revoked)
	}
	if g, _ := a.clientAuth().Get(gExt.ID); g.Status != auth.StatusRevoked || g.EndReason != auth.EndRevokeAll {
		t.Fatalf("ext grant status=%q reason=%q, want revoked/revoke_all", g.Status, g.EndReason)
	}
}

func TestClientAdminEvents(t *testing.T) {
	a, mux := newClientAdminTestApp(t)
	_, g1 := issueTestGrant(t, a, auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "ev-1"})
	issueTestGrant(t, a, auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "ev-2"})
	_, _ = a.clientAuth().Revoke(g1.ID, auth.EndUser)

	rec := doClientAdminRequest(t, mux, http.MethodGet, "/api/v1/clients/events?limit=2", a.token(), "")
	if rec.Code != http.StatusOK {
		t.Fatalf("events status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var payload struct {
		Events []clientEventView `json:"events"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(payload.Events) != 2 {
		t.Fatalf("events len = %d, want 2", len(payload.Events))
	}
	validKinds := map[string]bool{
		auth.EventAuthorized:   true,
		auth.EventReauthorized: true,
		auth.EventRevoked:      true,
		auth.EventExpired:      true,
		auth.EventRejected:     true,
		auth.EventReplaced:     true,
	}
	for _, ev := range payload.Events {
		if !validKinds[ev.Kind] {
			t.Fatalf("unexpected event kind %q", ev.Kind)
		}
		if _, err := time.Parse(time.RFC3339, ev.At); err != nil {
			t.Fatalf("event at %q not RFC3339: %v", ev.At, err)
		}
	}

	badRec := doClientAdminRequest(t, mux, http.MethodGet, "/api/v1/clients/events?limit=abc", a.token(), "")
	assertErrorCode(t, badRec, http.StatusBadRequest, "invalid_request")

	zeroRec := doClientAdminRequest(t, mux, http.MethodGet, "/api/v1/clients/events?limit=0", a.token(), "")
	assertErrorCode(t, zeroRec, http.StatusBadRequest, "invalid_request")
}

func TestClientAdminPolicy(t *testing.T) {
	a, mux := newClientAdminTestApp(t)
	_, g := issueTestGrant(t, a, auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "pol-1"})

	getRec := doClientAdminRequest(t, mux, http.MethodGet, "/api/v1/clients/policy", a.token(), "")
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET policy status = %d, body = %s", getRec.Code, getRec.Body.String())
	}
	var gotPolicy struct {
		IdleDays int `json:"idle_days"`
	}
	if err := json.Unmarshal(getRec.Body.Bytes(), &gotPolicy); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if gotPolicy.IdleDays != 90 {
		t.Fatalf("default idle_days = %d, want 90", gotPolicy.IdleDays)
	}

	putRec := doClientAdminRequest(t, mux, http.MethodPut, "/api/v1/clients/policy", a.token(), `{"idle_days":30}`)
	if putRec.Code != http.StatusOK {
		t.Fatalf("PUT policy status = %d, body = %s", putRec.Code, putRec.Body.String())
	}
	if err := json.Unmarshal(putRec.Body.Bytes(), &gotPolicy); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if gotPolicy.IdleDays != 30 {
		t.Fatalf("updated idle_days = %d, want 30", gotPolicy.IdleDays)
	}
	updated, ok := a.clientAuth().Get(g.ID)
	if !ok || updated.ExpiresPolicy != "idle:30d" {
		t.Fatalf("grant expires_policy = %q, want idle:30d", updated.ExpiresPolicy)
	}

	badRec := doClientAdminRequest(t, mux, http.MethodPut, "/api/v1/clients/policy", a.token(), `{"idle_days":7}`)
	assertErrorCode(t, badRec, http.StatusBadRequest, "invalid_policy")

	missingRec := doClientAdminRequest(t, mux, http.MethodPut, "/api/v1/clients/policy", a.token(), `{}`)
	assertErrorCode(t, missingRec, http.StatusBadRequest, "invalid_request")
}

func TestClientAdminPrune(t *testing.T) {
	a, mux := newClientAdminTestApp(t)
	rec := doClientAdminRequest(t, mux, http.MethodPost, "/api/v1/clients/prune", a.token(), "")
	if rec.Code != http.StatusOK {
		t.Fatalf("POST prune status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var payload struct {
		Pruned *int `json:"pruned"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if payload.Pruned == nil {
		t.Fatalf("missing pruned field in %s", rec.Body.String())
	}
}

func TestClientAdminAuthAndForbidden(t *testing.T) {
	a, mux := newClientAdminTestApp(t)

	// Unauthenticated request hits a.auth -> 401.
	unauth := doClientAdminRequest(t, mux, http.MethodGet, "/api/v1/clients", "", "")
	assertErrorCode(t, unauth, http.StatusUnauthorized, "invalid_token")

	// Bypassing a.auth directly into adminClientHandler with non-admin request -> 403 insufficient_scope.
	h := a.adminClientHandler(a.clientAdminList)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/clients", nil)
	rec := httptest.NewRecorder()
	h(rec, req)
	assertErrorCode(t, rec, http.StatusForbidden, "insufficient_scope")

	// Admin request when authStore is nil -> 503 auth_unavailable.
	saved := a.authStore
	a.authStore = nil
	t.Cleanup(func() { a.authStore = saved })
	unavail := doClientAdminRequest(t, mux, http.MethodGet, "/api/v1/clients", a.token(), "")
	assertErrorCode(t, unavail, http.StatusServiceUnavailable, "auth_unavailable")
}

func TestClientAdminLogout(t *testing.T) {
	a, mux := newClientAdminTestApp(t)
	_, g := issueTestGrant(t, a, auth.IssueRequest{ClientType: auth.ClientTypeT3PowerTools, ClientID: "logout-1"})

	rec := httptest.NewRecorder()
	a.clientLogout(rec, g)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("clientLogout status = %d, want 204; body = %s", rec.Code, rec.Body.String())
	}
	got, ok := a.clientAuth().Get(g.ID)
	if !ok {
		t.Fatalf("grant missing after logout")
	}
	if got.Status != auth.StatusRevoked || got.EndReason != auth.EndClientLogout {
		t.Fatalf("status=%q reason=%q, want revoked/client_logout", got.Status, got.EndReason)
	}

	adminLogout := doClientAdminRequest(t, mux, http.MethodPost, "/api/v1/client/logout", a.token(), "")
	assertErrorCode(t, adminLogout, http.StatusBadRequest, "not_a_client")
}
