package app

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/auth"
)

const (
	maxClientAdminBodyBytes   = 16 * 1024
	maxClientDisplayNameRunes = 120
	defaultClientEventsLimit  = 100
)

type clientView struct {
	ID                  string   `json:"id"`
	ClientType          string   `json:"client_type"`
	ClientID            string   `json:"client_id"`
	DisplayName         string   `json:"display_name"`
	Label               string   `json:"label"`
	ClientVersion       string   `json:"client_version"`
	TokenHint           string   `json:"token_hint"`
	Scopes              []string `json:"scopes"`
	ApprovedExe         string   `json:"approved_exe"`
	ApprovedSigner      string   `json:"approved_signer"`
	ApprovedSignerValid *bool    `json:"approved_signer_valid"`
	ApprovedParent      string   `json:"approved_parent"`
	FirstAuthorizedAt   *string  `json:"first_authorized_at"`
	LastReauthorizedAt  *string  `json:"last_reauthorized_at"`
	ReauthorizeCount    int      `json:"reauthorize_count"`
	LastUsedAt          *string  `json:"last_used_at"`
	LastUsedExe         string   `json:"last_used_exe"`
	ExpiresPolicy       string   `json:"expires_policy"`
	ExpiresAt           *string  `json:"expires_at"`
	Status              string   `json:"status"`
	EndedAt             *string  `json:"ended_at"`
	EndReason           string   `json:"end_reason"`
	Online              bool     `json:"online"`
	Migrated            bool     `json:"migrated"`
}

type clientEventView struct {
	At      string `json:"at"`
	GrantID string `json:"grant_id"`
	Kind    string `json:"kind"`
	Detail  string `json:"detail"`
}

func (a *App) registerClientAdminRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/clients", a.auth(a.adminClientHandler(a.clientAdminList)))
	mux.HandleFunc("GET /api/v1/clients/{id}", a.auth(a.adminClientHandler(a.clientAdminGet)))
	mux.HandleFunc("PATCH /api/v1/clients/{id}", a.auth(a.adminClientHandler(a.clientAdminPatch)))
	mux.HandleFunc("DELETE /api/v1/clients/{id}", a.auth(a.adminClientHandler(a.clientAdminDelete)))
	mux.HandleFunc("POST /api/v1/clients/revoke", a.auth(a.adminClientHandler(a.clientAdminRevoke)))
	mux.HandleFunc("GET /api/v1/clients/events", a.auth(a.adminClientHandler(a.clientAdminEvents)))
	mux.HandleFunc("GET /api/v1/clients/policy", a.auth(a.adminClientHandler(a.clientAdminGetPolicy)))
	mux.HandleFunc("PUT /api/v1/clients/policy", a.auth(a.adminClientHandler(a.clientAdminPutPolicy)))
	mux.HandleFunc("POST /api/v1/clients/prune", a.auth(a.adminClientHandler(a.clientAdminPrune)))
	mux.HandleFunc("POST /api/v1/client/logout", a.auth(a.clientLogoutHandler))
}

func (a *App) adminClientHandler(fn func(http.ResponseWriter, *http.Request, *auth.Store)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !a.isAdminRequest(r) {
			fail(w, http.StatusForbidden, "insufficient_scope")
			return
		}
		st := a.clientAuth()
		if st == nil {
			fail(w, http.StatusServiceUnavailable, "auth_unavailable")
			return
		}
		fn(w, r, st)
	}
}

func (a *App) toClientView(g auth.Grant) clientView {
	version := a.clientReportedVersion(g.ID)
	if version == "" {
		version = g.ClientVersion
	}
	scopes := make([]string, len(g.Scopes))
	copy(scopes, g.Scopes)

	var signerValid *bool
	if g.ApprovedSignerValid != nil {
		v := *g.ApprovedSignerValid
		signerValid = &v
	}

	var expiresAt *string
	online := false
	if g.Status == auth.StatusActive {
		expiresAt = formatOptionalTime(auth.ExpiresAt(g))
		online = a.clientOnline(g.ID)
	}

	return clientView{
		ID:                  g.ID,
		ClientType:          g.ClientType,
		ClientID:            g.ClientID,
		DisplayName:         g.DisplayName,
		Label:               g.Label,
		ClientVersion:       version,
		TokenHint:           g.TokenHint,
		Scopes:              scopes,
		ApprovedExe:         g.ApprovedExe,
		ApprovedSigner:      g.ApprovedSigner,
		ApprovedSignerValid: signerValid,
		ApprovedParent:      g.ApprovedParent,
		FirstAuthorizedAt:   formatOptionalTime(&g.FirstAuthorizedAt),
		LastReauthorizedAt:  formatOptionalTime(g.LastReauthorizedAt),
		ReauthorizeCount:    g.ReauthorizeCount,
		LastUsedAt:          formatOptionalTime(g.LastUsedAt),
		LastUsedExe:         g.LastUsedExe,
		ExpiresPolicy:       g.ExpiresPolicy,
		ExpiresAt:           expiresAt,
		Status:              g.Status,
		EndedAt:             formatOptionalTime(g.EndedAt),
		EndReason:           g.EndReason,
		Online:              online,
		Migrated:            g.Migrated,
	}
}

func formatOptionalTime(t *time.Time) *string {
	if t == nil || t.IsZero() {
		return nil
	}
	s := t.UTC().Format(time.RFC3339)
	return &s
}

func (a *App) clientAdminList(w http.ResponseWriter, r *http.Request, st *auth.Store) {
	status := r.URL.Query().Get("status")
	if status == "" {
		status = "active"
	}
	switch status {
	case "active", "ended", "all":
	default:
		fail(w, http.StatusBadRequest, "invalid_request")
		return
	}
	grants := st.List(status)
	views := make([]clientView, 0, len(grants))
	for _, g := range grants {
		views = append(views, a.toClientView(g))
	}
	writeJSON(w, http.StatusOK, map[string]any{"clients": views})
}

func (a *App) clientAdminGet(w http.ResponseWriter, r *http.Request, st *auth.Store) {
	id := r.PathValue("id")
	if id == "" {
		fail(w, http.StatusNotFound, "client_not_found")
		return
	}
	g, ok := st.Get(id)
	if !ok {
		fail(w, http.StatusNotFound, "client_not_found")
		return
	}
	writeJSON(w, http.StatusOK, a.toClientView(g))
}

func (a *App) clientAdminPatch(w http.ResponseWriter, r *http.Request, st *auth.Store) {
	id := r.PathValue("id")
	if id == "" {
		fail(w, http.StatusNotFound, "client_not_found")
		return
	}
	var body struct {
		DisplayName   *string `json:"display_name"`
		ExpiresPolicy *string `json:"expires_policy"`
	}
	if status, code := decodeStrict(w, r, maxClientAdminBodyBytes, &body); status != 0 {
		fail(w, status, code)
		return
	}
	if body.DisplayName == nil && body.ExpiresPolicy == nil {
		fail(w, http.StatusBadRequest, "invalid_request")
		return
	}
	var displayName *string
	if body.DisplayName != nil {
		trimmed := strings.TrimSpace(*body.DisplayName)
		if utf8.RuneCountInString(trimmed) > maxClientDisplayNameRunes {
			fail(w, http.StatusBadRequest, "invalid_request")
			return
		}
		displayName = &trimmed
	}
	g, err := st.Update(id, displayName, body.ExpiresPolicy)
	if err != nil {
		switch {
		case errors.Is(err, auth.ErrNotFound):
			fail(w, http.StatusNotFound, "client_not_found")
		case errors.Is(err, auth.ErrInvalidPolicy):
			fail(w, http.StatusBadRequest, "invalid_policy")
		default:
			fail(w, http.StatusInternalServerError, "internal_error")
		}
		return
	}
	a.root().notifyEventSubscribers()
	writeJSON(w, http.StatusOK, a.toClientView(g))
}

func (a *App) clientAdminDelete(w http.ResponseWriter, r *http.Request, st *auth.Store) {
	id := r.PathValue("id")
	if id == "" {
		fail(w, http.StatusNotFound, "client_not_found")
		return
	}
	if _, err := st.Revoke(id, auth.EndUser); err != nil {
		if errors.Is(err, auth.ErrNotFound) {
			fail(w, http.StatusNotFound, "client_not_found")
			return
		}
		fail(w, http.StatusInternalServerError, "internal_error")
		return
	}
	a.root().notifyEventSubscribers()
	w.WriteHeader(http.StatusNoContent)
}

func (a *App) clientAdminRevoke(w http.ResponseWriter, r *http.Request, st *auth.Store) {
	var body struct {
		ClientType   string `json:"client_type"`
		All          bool   `json:"all"`
		ExceptOnline bool   `json:"except_online"`
	}
	if status, code := decodeStrict(w, r, maxClientAdminBodyBytes, &body); status != 0 {
		fail(w, status, code)
		return
	}
	clientType := strings.TrimSpace(body.ClientType)
	if clientType == "" && !body.All {
		fail(w, http.StatusBadRequest, "invalid_request")
		return
	}
	reason := auth.EndUser
	if body.All {
		reason = auth.EndRevokeAll
	}
	revoked, err := st.RevokeWhere(func(g auth.Grant) bool {
		if !body.All && g.ClientType != clientType {
			return false
		}
		if body.ExceptOnline && a.clientOnline(g.ID) {
			return false
		}
		return true
	}, reason)
	if err != nil {
		fail(w, http.StatusInternalServerError, "internal_error")
		return
	}
	if len(revoked) > 0 {
		a.root().notifyEventSubscribers()
	}
	writeJSON(w, http.StatusOK, map[string]int{"revoked": len(revoked)})
}

func (a *App) clientAdminEvents(w http.ResponseWriter, r *http.Request, st *auth.Store) {
	limit := defaultClientEventsLimit
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 {
			fail(w, http.StatusBadRequest, "invalid_request")
			return
		}
		if n > auth.MaxEvents {
			n = auth.MaxEvents
		}
		limit = n
	}
	events := st.Events(limit)
	views := make([]clientEventView, 0, len(events))
	for _, ev := range events {
		views = append(views, clientEventView{
			At:      ev.At.UTC().Format(time.RFC3339),
			GrantID: ev.GrantID,
			Kind:    ev.Kind,
			Detail:  ev.Detail,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"events": views})
}

func (a *App) clientAdminGetPolicy(w http.ResponseWriter, r *http.Request, st *auth.Store) {
	writeJSON(w, http.StatusOK, map[string]int{"idle_days": st.IdleDays()})
}

func (a *App) clientAdminPutPolicy(w http.ResponseWriter, r *http.Request, st *auth.Store) {
	var body struct {
		IdleDays *int `json:"idle_days"`
	}
	if status, code := decodeStrict(w, r, maxClientAdminBodyBytes, &body); status != 0 {
		fail(w, status, code)
		return
	}
	if body.IdleDays == nil {
		fail(w, http.StatusBadRequest, "invalid_request")
		return
	}
	if err := st.SetIdleDays(*body.IdleDays); err != nil {
		if errors.Is(err, auth.ErrInvalidPolicy) {
			fail(w, http.StatusBadRequest, "invalid_policy")
			return
		}
		fail(w, http.StatusInternalServerError, "internal_error")
		return
	}
	a.root().notifyEventSubscribers()
	writeJSON(w, http.StatusOK, map[string]int{"idle_days": st.IdleDays()})
}

func (a *App) clientAdminPrune(w http.ResponseWriter, r *http.Request, st *auth.Store) {
	pruned, err := st.Prune()
	if err != nil {
		fail(w, http.StatusInternalServerError, "internal_error")
		return
	}
	if pruned > 0 {
		a.root().notifyEventSubscribers()
	}
	writeJSON(w, http.StatusOK, map[string]int{"pruned": pruned})
}

func (a *App) clientLogoutHandler(w http.ResponseWriter, r *http.Request) {
	g, ok := a.clientGrantFromRequest(r)
	if !ok {
		fail(w, http.StatusBadRequest, "not_a_client")
		return
	}
	a.clientLogout(w, g)
}

func (a *App) clientLogout(w http.ResponseWriter, g auth.Grant) {
	st := a.clientAuth()
	if st == nil {
		fail(w, http.StatusServiceUnavailable, "auth_unavailable")
		return
	}
	if _, err := st.Revoke(g.ID, auth.EndClientLogout); err != nil {
		if errors.Is(err, auth.ErrNotFound) {
			fail(w, http.StatusNotFound, "client_not_found")
			return
		}
		fail(w, http.StatusInternalServerError, "internal_error")
		return
	}
	a.root().notifyEventSubscribers()
	w.WriteHeader(http.StatusNoContent)
}
