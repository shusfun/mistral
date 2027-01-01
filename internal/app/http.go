package app

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/auth"
)

func extractOriginHost(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return u.Host
}

func (a *App) requestLogAuthMeta(r *http.Request) (authKind, clientType string) {
	expected := a.token()
	token := ""
	usedCookie := false
	if value := r.Header.Get("Authorization"); strings.HasPrefix(value, "Bearer ") {
		token = strings.TrimPrefix(value, "Bearer ")
	}
	if token == "" {
		if c, e := r.Cookie("mistral_session"); e == nil && c.Value != "" {
			token = c.Value
			usedCookie = true
		}
	}
	if expected == "" || token == "" {
		return "none", "none"
	}
	if subtle.ConstantTimeCompare([]byte(token), []byte(expected)) == 1 {
		if usedCookie && r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS" {
			if r.Header.Get("X-Mistral-UI") != "1" && r.Header.Get("Sec-Fetch-Site") != "same-origin" {
				origin := r.Header.Get("Origin")
				if u, ok := parseStrictOrigin(origin); !ok || (u.Scheme != "http" && u.Scheme != "https") || !strings.EqualFold(u.Host, r.Host) {
					return "none", "none"
				}
			}
		}
		if r.Header.Get("X-Mistral-UI") == "1" || usedCookie {
			return "admin", "manager"
		}
		return "admin", "api"
	}
	if !usedCookie {
		if g, ok := a.clientGrantFromRequest(r); ok {
			return "extension", g.ClientType
		}
	}
	return "none", "none"
}

var ssePingInterval = 15 * time.Second

func decodeJSONBody(w http.ResponseWriter, r *http.Request, maxBytes int64, allowUnknown bool, v any) (int, string) {
	if r.Body == nil {
		return 400, "invalid_json"
	}
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBytes))
	if !allowUnknown {
		d.DisallowUnknownFields()
	}
	if err := d.Decode(v); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return 413, "payload_too_large"
		}
		return 400, "invalid_json"
	}
	if err := d.Decode(&struct{}{}); err != io.EOF {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return 413, "payload_too_large"
		}
		return 400, "invalid_json"
	}
	return 0, ""
}

func decodeStrict(w http.ResponseWriter, r *http.Request, maxBytes int64, v any) (int, string) {
	return decodeJSONBody(w, r, maxBytes, false, v)
}

func decodeCompat(w http.ResponseWriter, r *http.Request, maxBytes int64, v any) (int, string) {
	return decodeJSONBody(w, r, maxBytes, true, v)
}

func parseStrictOrigin(raw string) (*url.URL, bool) {
	if raw == "" || strings.TrimSpace(raw) != raw {
		return nil, false
	}
	for _, r := range raw {
		if r <= 0x20 || r == 0x7f {
			return nil, false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.Path != "" || u.RawPath != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawFragment != "" || u.Opaque != "" {
		return nil, false
	}
	switch u.Scheme {
	case "http", "https":
		if !strings.EqualFold(raw, u.Scheme+"://"+u.Host) {
			return nil, false
		}
		return u, true
	case "chrome-extension":
		if u.Port() != "" || !strings.EqualFold(raw, "chrome-extension://"+u.Host) {
			return nil, false
		}
		return u, true
	default:
		return nil, false
	}
}

func extensionCORSAllowedPath(path string) bool {
	if _, ok := auth.RequiredScope("GET", path); ok {
		return true
	}
	if _, ok := auth.RequiredScope("POST", path); ok {
		return true
	}
	return path == "/api/v1/extension/pair/request" ||
		path == "/api/v1/extension/pair/poll"
}

func (a *App) Handler() http.Handler {
	mux := http.NewServeMux()
	a.registerCoreHTTPRoutes(mux)
	mux.HandleFunc("/", a.auth(a.routeProxy))
	return a.handshakeMiddleware(a.wrapMiddleware(a.clientAPIGate(mux)))
}

func (a *App) wrapMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r = r.WithContext(withRequestAuthSlot(r.Context()))
		trace := r.Header.Get("traceparent")
		if !validTraceparent(trace) {
			trace = "00-" + randomToken()[:32] + "-" + randomToken()[:16] + "-01"
		}
		r.Header.Set("traceparent", trace)
		w.Header().Set("traceparent", trace)
		requestID := randomToken()[:16]
		w.Header().Set("X-Request-ID", requestID)
		rw := &recordingWriter{ResponseWriter: w}
		if _, ok := w.(http.Flusher); ok {
			w = &flushingRecordingWriter{recordingWriter: rw}
		} else {
			w = rw
		}
		started := time.Now()
		defer func() {
			// Idle health probes and extension heartbeats must not spam manager.log.
			if r.URL.Path == "/healthz" && (rw.status == 200 || rw.status == 503) ||
				r.URL.Path == "/api/v1/extension/heartbeat" && rw.status == 200 {
				return
			}
			durMs := time.Since(started).Milliseconds()
			if rw.status >= 400 {
				authKind, clientType := a.requestLogAuthMeta(r)
				slog.Info("http.request",
					"traceId", trace[3:35],
					"spanId", trace[36:52],
					"requestId", requestID,
					"method", r.Method,
					"path", r.URL.Path,
					"status", rw.status,
					"durationMs", durMs,
					"authKind", authKind,
					"clientType", clientType,
					"originHost", extractOriginHost(r.Header.Get("Origin")),
					"ua", truncateRunes(r.UserAgent(), 64),
				)
				return
			}
			slog.Info("http.request", "traceId", trace[3:35], "spanId", trace[36:52], "requestId", requestID, "method", r.Method, "path", r.URL.Path, "status", rw.status, "durationMs", durMs)
		}()
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		normHost := strings.TrimSuffix(strings.ToLower(host), ".")
		ip := net.ParseIP(normHost)
		if normHost != "localhost" && (ip == nil || !ip.IsLoopback()) {
			fail(w, 403, "host_rejected")
			return
		}
		origin := r.Header.Get("Origin")
		if origin != "" {
			u, ok := parseStrictOrigin(origin)
			allowed := false
			emitCORS := false
			if ok {
				if u.Scheme == "chrome-extension" {
					allowed = a.allowedExtensionID(u.Host)
					emitCORS = allowed && extensionCORSAllowedPath(r.URL.Path)
				} else if (u.Scheme == "http" || u.Scheme == "https") && strings.EqualFold(u.Host, r.Host) {
					allowed = true
					emitCORS = true
				}
			}
			if !allowed {
				fail(w, 403, "origin_rejected")
				return
			}
			if emitCORS {
				canonicalOrigin := u.Scheme + "://" + u.Host
				w.Header().Set("Access-Control-Allow-Origin", canonicalOrigin)
				w.Header().Set("Vary", "Origin")
				w.Header().Set("Access-Control-Allow-Headers", corsAllowHeaders)
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
				w.Header().Set("Access-Control-Expose-Headers", corsExposeHeaders)
			}
			if r.Method == "OPTIONS" {
				if !emitCORS {
					fail(w, 403, "origin_rejected")
					return
				}
				w.WriteHeader(204)
				return
			}
		} else if r.Method == "OPTIONS" {
			w.WriteHeader(204)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func validTraceparent(s string) bool {
	if len(s) != 55 || s[:3] != "00-" || s[35] != '-' || s[52] != '-' {
		return false
	}
	for _, c := range s[3:35] + s[36:52] + s[53:] {
		if !strings.ContainsRune("0123456789abcdef", c) {
			return false
		}
	}
	return s[3:35] != strings.Repeat("0", 32) && s[36:52] != strings.Repeat("0", 16)
}

var defaultAllowedExtensions = map[string]bool{
	"epficbaecbjclndbkkkdoliihpnbdejm": true,
	"edhbbapfabbclogflaljpghhfmkopohn": true,
}

func (a *App) allowedExtensionID(extID string) bool {
	id := strings.ToLower(strings.TrimSpace(extID))
	if defaultAllowedExtensions[id] {
		return true
	}
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	for _, custom := range root.config.AllowedExtensions {
		if strings.ToLower(strings.TrimSpace(custom)) == id {
			return true
		}
	}
	return false
}

func (a *App) authIdentity(r *http.Request) (kind string, callerID string) {
	kind, callerID, _ = a.authIdentityWithError(r)
	return kind, callerID
}

func (a *App) authIdentityWithError(r *http.Request) (kind string, callerID string, err error) {
	expected := a.token()
	if expected == "" {
		return "", "", auth.ErrInvalidToken
	}
	token := ""
	usedCookie := false
	if value := r.Header.Get("Authorization"); strings.HasPrefix(value, "Bearer ") {
		token = strings.TrimPrefix(value, "Bearer ")
	}
	if token == "" {
		if c, e := r.Cookie("mistral_session"); e == nil && c.Value != "" {
			token = c.Value
			usedCookie = true
		}
	}
	if token == "" {
		return "", "", auth.ErrInvalidToken
	}
	if subtle.ConstantTimeCompare([]byte(token), []byte(expected)) != 1 {
		if !usedCookie {
			g, authErr := a.authenticateClientBearer(r, token)
			if authErr == nil {
				return "client", "grant:" + g.ID, nil
			}
			return "", "", authErr
		}
		return "", "", auth.ErrInvalidToken
	}
	// Protect Cookie-authenticated state-changing requests against cross-port localhost CSRF (M-S13).
	if usedCookie && r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS" {
		if r.Header.Get("X-Mistral-UI") == "1" || r.Header.Get("Sec-Fetch-Site") == "same-origin" {
			return "admin", "admin", nil
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			if u, ok := parseStrictOrigin(origin); ok && (u.Scheme == "http" || u.Scheme == "https") && strings.EqualFold(u.Host, r.Host) {
				return "admin", "admin", nil
			}
		}
		return "", "", auth.ErrInvalidToken
	}
	return "admin", "admin", nil
}

func (a *App) authorized(r *http.Request) bool {
	kind, _ := a.authIdentity(r)
	return kind != ""
}

func (a *App) isAdminRequest(r *http.Request) bool {
	kind, _ := a.authIdentity(r)
	return kind == "admin"
}

func (a *App) callerIdentity(r *http.Request) string {
	_, id := a.authIdentity(r)
	return id
}

func (a *App) auth(f http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		kind, _, err := a.authIdentityWithError(r)
		if kind == "" {
			code := "invalid_token"
			switch {
			case errors.Is(err, auth.ErrTokenExpired):
				code = "token_expired"
			case errors.Is(err, auth.ErrTokenRevoked):
				code = "token_revoked"
			}
			fail(w, 401, code)
			return
		}
		if kind == "client" {
			g, ok := a.clientGrantFromRequest(r)
			if !ok {
				fail(w, 401, "invalid_token")
				return
			}
			scope, found := auth.RequiredScope(r.Method, r.URL.Path)
			if !found || !auth.HasScope(g, scope) {
				fail(w, 403, "insufficient_scope")
				return
			}
			a.recordClientSeen(g.ID, "")
		}
		f(w, r)
	}
}

func (a *App) setCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{Name: "mistral_session", Value: a.token(), Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
}

func (a *App) session(w http.ResponseWriter, r *http.Request) {
	if !a.authorized(r) {
		fail(w, 401, "invalid_token")
		return
	}
	a.setCookie(w)
	writeJSON(w, 200, map[string]bool{"ok": true})
}
