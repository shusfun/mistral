package app

import (
	"context"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	uiTicketTTL         = 30 * time.Second
	uiSessionTTL        = 12 * time.Hour
	uiMaxTickets        = 64
	uiMaxSessions       = 64
	uiSessionCookieName = "mistral_ui_session"
	uiAuthExchangePath  = "/_ui-auth"
)

type uiTicketEntry struct {
	deploymentID string
	expiresAt    time.Time
}

type uiSessionEntry struct {
	deploymentID string
	expiresAt    time.Time
}

type uiSessionDeploymentKey struct{}

func withUISessionDeployment(ctx context.Context, deploymentID string) context.Context {
	return context.WithValue(ctx, uiSessionDeploymentKey{}, deploymentID)
}

func uiSessionDeploymentFromRequest(r *http.Request) string {
	v, _ := r.Context().Value(uiSessionDeploymentKey{}).(string)
	return v
}

func (a *App) clearUIAuth() {
	root := a.root()
	root.uiAuthMu.Lock()
	clear(root.uiTickets)
	clear(root.uiSessions)
	root.uiAuthMu.Unlock()
}

func (a *App) pruneUITicketsLocked(now time.Time) {
	for k, v := range a.uiTickets {
		if !now.Before(v.expiresAt) {
			delete(a.uiTickets, k)
		}
	}
	for len(a.uiTickets) >= uiMaxTickets {
		var oldestKey string
		var oldestTime time.Time
		for k, v := range a.uiTickets {
			if oldestKey == "" || v.expiresAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = v.expiresAt
			}
		}
		if oldestKey == "" {
			break
		}
		delete(a.uiTickets, oldestKey)
	}
}

func (a *App) pruneUISessionsLocked(now time.Time) {
	for k, v := range a.uiSessions {
		if !now.Before(v.expiresAt) {
			delete(a.uiSessions, k)
		}
	}
	for len(a.uiSessions) >= uiMaxSessions {
		var oldestKey string
		var oldestTime time.Time
		for k, v := range a.uiSessions {
			if oldestKey == "" || v.expiresAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = v.expiresAt
			}
		}
		if oldestKey == "" {
			break
		}
		delete(a.uiSessions, oldestKey)
	}
}

func (a *App) issueUITicket(w http.ResponseWriter, r *http.Request) {
	if !a.isAdminRequest(r) {
		fail(w, http.StatusForbidden, "admin_required")
		return
	}
	var req struct {
		ID string `json:"id"`
	}
	if r.Body != nil {
		var peek [1]byte
		n, _ := r.Body.Read(peek[:])
		if n > 0 {
			r.Body = io.NopCloser(io.MultiReader(strings.NewReader(string(peek[:n])), r.Body))
			if status, code := decodeStrict(w, r, 1<<16, &req); status != 0 {
				fail(w, status, code)
				return
			}
		}
	}
	child, err := a.resolveDeployment(strings.TrimSpace(req.ID))
	if err != nil {
		fail(w, http.StatusNotFound, err.Error())
		return
	}
	child.mu.Lock()
	running := child.engine != nil
	child.mu.Unlock()
	if !running {
		fail(w, http.StatusServiceUnavailable, "runtime_stopped")
		return
	}
	canonical := child.canonicalID()
	now := time.Now().UTC()
	expiresAt := now.Add(uiTicketTTL)
	ticket := randomToken()

	root := a.root()
	root.uiAuthMu.Lock()
	if root.uiTickets == nil {
		root.uiTickets = map[string]uiTicketEntry{}
	}
	root.pruneUITicketsLocked(now)
	root.uiTickets[ticket] = uiTicketEntry{
		deploymentID: canonical,
		expiresAt:    expiresAt,
	}
	root.uiAuthMu.Unlock()

	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"path":          uiAuthExchangePath + "?ticket=" + ticket,
		"expires_at":    expiresAt.Format(time.RFC3339),
		"deployment_id": canonical,
	})
}

func (a *App) exchangeUITicket(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Referrer-Policy", "no-referrer")

	ticket := strings.TrimSpace(r.URL.Query().Get("ticket"))
	if ticket == "" {
		fail(w, http.StatusUnauthorized, "invalid_ui_ticket")
		return
	}

	now := time.Now().UTC()
	root := a.root()
	root.uiAuthMu.Lock()
	entry, ok := root.uiTickets[ticket]
	if ok {
		delete(root.uiTickets, ticket)
	}
	if !ok || !now.Before(entry.expiresAt) {
		root.uiAuthMu.Unlock()
		fail(w, http.StatusUnauthorized, "invalid_ui_ticket")
		return
	}
	if root.uiSessions == nil {
		root.uiSessions = map[string]uiSessionEntry{}
	}
	root.pruneUISessionsLocked(now)
	sid := randomToken()
	root.uiSessions[sid] = uiSessionEntry{
		deploymentID: entry.deploymentID,
		expiresAt:    now.Add(uiSessionTTL),
	}
	root.uiAuthMu.Unlock()

	http.SetCookie(w, &http.Cookie{
		Name:     uiSessionCookieName,
		Value:    sid,
		Path:     "/",
		MaxAge:   int(uiSessionTTL.Seconds()),
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	})
	http.SetCookie(w, &http.Cookie{
		Name:     "mistral_instance",
		Value:    entry.deploymentID,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	})
	http.Redirect(w, r, "/ui", http.StatusSeeOther)
}

func (a *App) validateUISessionCookie(r *http.Request) (string, bool) {
	if strings.HasPrefix(r.URL.Path, "/api/v1/") {
		return "", false
	}
	c, err := r.Cookie(uiSessionCookieName)
	if err != nil {
		return "", false
	}
	sid := strings.TrimSpace(c.Value)
	if sid == "" {
		return "", false
	}
	now := time.Now().UTC()
	root := a.root()
	root.uiAuthMu.Lock()
	entry, ok := root.uiSessions[sid]
	if ok && !now.Before(entry.expiresAt) {
		delete(root.uiSessions, sid)
		ok = false
	}
	root.uiAuthMu.Unlock()
	if !ok {
		return "", false
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
		// Origin header (if present) is already verified to match r.Host by wrapMiddleware.
		if strings.TrimSpace(r.Header.Get("Origin")) == "" &&
			!strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "same-origin") {
			return "", false
		}
	}
	return entry.deploymentID, true
}

func (a *App) authProxy(f http.HandlerFunc) http.HandlerFunc {
	bearerAuth := a.auth(f)
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "" {
			if depID, ok := a.validateUISessionCookie(r); ok {
				f(w, r.WithContext(withUISessionDeployment(r.Context(), depID)))
				return
			}
		}
		bearerAuth(w, r)
	}
}
