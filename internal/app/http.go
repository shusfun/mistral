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

var validManagerRoutes = map[string]bool{
	"overview":   true,
	"translate":  true,
	"instances":  true,
	"models":     true,
	"channels":   true,
	"cache":      true,
	"device":     true,
	"connection": true,
	"activity":   true,
	"updates":    true,
}

func normalizeManagerRouteAlias(raw string) string {
	route := strings.TrimSpace(raw)
	route = strings.TrimPrefix(route, "#")
	if route == "settings" {
		return "updates"
	}
	return route
}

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
	a.registerCoreRoutes(mux)
	a.registerStorageAndPackRoutes(mux)
	a.registerExtensionAndOCRRoutes(mux)
	a.registerModelAndRuntimeRoutes(mux)
	mux.HandleFunc("/", a.auth(a.routeProxy))
	return a.handshakeMiddleware(a.wrapMiddleware(a.clientAPIGate(mux)))
}

func (a *App) registerCoreRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /healthz", a.health)
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/manage", http.StatusTemporaryRedirect)
	})
	mux.HandleFunc("GET /favicon.ico", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /manage", a.manage)
	mux.HandleFunc("GET /manage/", a.manage)
	mux.HandleFunc("POST /api/v1/session", a.session)
	mux.HandleFunc("POST /api/v1/session/code", a.sessionCode)
	mux.HandleFunc("POST /api/v1/session/exchange", a.sessionExchange)
	mux.HandleFunc("POST /api/v1/manager/quit", a.auth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 202, map[string]bool{"ok": true})
		go a.Close()
	}))
	mux.HandleFunc("POST /api/v1/ui-events", a.auth(a.uiEvents))
	mux.HandleFunc("GET /api/v1/status", a.auth(a.status))
	mux.HandleFunc("POST /api/v1/manager/show", a.auth(a.managerShow))
	mux.HandleFunc("GET /api/v1/recommend", a.auth(a.recommend))
	mux.HandleFunc("GET /api/v1/capabilities", a.auth(a.capabilities))
	mux.HandleFunc("POST /api/v1/capabilities", a.auth(a.capabilities))
	mux.HandleFunc("POST /api/v1/settings", a.auth(a.settings))
	mux.HandleFunc("POST /api/v1/settings/reset", a.auth(a.settingsReset))
	mux.HandleFunc("POST /api/v1/token/rotate", a.auth(a.tokenRotate))
	mux.HandleFunc("GET /api/v1/token", a.auth(func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]string{"token": a.token()}) }))
	mux.HandleFunc("GET /api/v1/devices", a.auth(a.devices))
	mux.HandleFunc("GET /api/v1/diagnostics", a.auth(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Disposition", `attachment; filename="mistral-diagnostics.json"`)
		writeJSON(w, 200, a.exportDiagnostics())
	}))
	mux.HandleFunc("GET /api/v1/events", a.auth(a.events))
	mux.HandleFunc("GET /api/v1/logs", a.auth(a.managerLogs))
	mux.HandleFunc("POST /api/v1/tasks/cancel", a.auth(a.tasksCancel))
	mux.HandleFunc("POST /api/v1/update/check", a.auth(a.updateCheck))
	mux.HandleFunc("POST /api/v1/update/install", a.auth(a.updateInstall))
	mux.HandleFunc("POST /api/v1/update/restart", a.auth(a.updateRestart))
}

func (a *App) registerStorageAndPackRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/storage/temp", a.auth(a.storageTemp))
	mux.HandleFunc("POST /api/v1/storage/cleanup", a.auth(a.storageCleanup))
	mux.HandleFunc("GET /api/v1/storage/legacy", a.auth(a.legacyStorageStatusHandler))
	mux.HandleFunc("POST /api/v1/storage/legacy/cleanup", a.auth(a.legacyStorageCleanupHandler))
	mux.HandleFunc("GET /api/v1/store/status", a.auth(a.storeStatusHandler))
	mux.HandleFunc("POST /api/v1/cache/flush", a.auth(a.cacheFlushHandler))
	mux.HandleFunc("GET /api/v1/cache/stats", a.auth(a.cacheStatsHandler))
	mux.HandleFunc("GET /api/v1/stats", a.auth(a.statsHandler))
	mux.HandleFunc("GET /api/v1/overview/live", a.auth(a.overviewLiveHandler))
	mux.HandleFunc("GET /api/v1/glossary", a.auth(a.glossaryListHandler))
	mux.HandleFunc("POST /api/v1/glossary/save", a.auth(a.glossarySaveHandler))
	mux.HandleFunc("POST /api/v1/glossary/delete", a.auth(a.glossaryDeleteHandler))
	mux.HandleFunc("POST /api/v1/glossary/adopt", a.auth(a.glossaryAdoptHandler))
	mux.HandleFunc("POST /api/v1/glossary/reject", a.auth(a.glossaryRejectHandler))
	mux.HandleFunc("POST /api/v1/glossary/batch", a.auth(a.glossaryBatchHandler))
	mux.HandleFunc("POST /api/v1/glossary/import", a.auth(a.glossaryImportHandler))
	mux.HandleFunc("POST /api/v1/glossary/curate/config", a.auth(a.glossaryCurateConfigHandler))
	mux.HandleFunc("POST /api/v1/glossary/curate/run", a.auth(a.glossaryCurateRunHandler))
	mux.HandleFunc("POST /api/v1/glossary/batches/undo", a.auth(a.glossaryBatchUndoHandler))
	mux.HandleFunc("POST /api/v1/cache/clear", a.auth(a.cacheClearHandler))
	mux.HandleFunc("POST /api/v1/usage/clear", a.auth(a.usageClearHandler))
	mux.HandleFunc("GET /api/v1/packs", a.auth(a.packsListHandler))
	mux.HandleFunc("POST /api/v1/packs/import", a.auth(a.packsImportHandler))
	mux.HandleFunc("POST /api/v1/packs/configure", a.auth(a.packsConfigureHandler))
	mux.HandleFunc("POST /api/v1/packs/rollback", a.auth(a.packsActionHandler("rollback")))
	mux.HandleFunc("POST /api/v1/packs/abort", a.auth(a.packsActionHandler("abort")))
	mux.HandleFunc("POST /api/v1/packs/delete", a.auth(a.packsActionHandler("delete")))
	mux.HandleFunc("GET /api/v1/revisions", a.auth(a.revisionsHandler))
	mux.HandleFunc("POST /api/v1/revisions", a.auth(a.revisionsHandler))
	mux.HandleFunc("GET /api/v1/revisions/history", a.auth(a.revisionsHistoryHandler))
	mux.HandleFunc("POST /api/v1/revisions/delete", a.auth(a.revisionsDeleteHandler))
	mux.HandleFunc("GET /api/v1/channels", a.auth(a.channelsListHandler))
	mux.HandleFunc("POST /api/v1/channels/save", a.auth(a.channelsSaveHandler))
	mux.HandleFunc("POST /api/v1/channels/delete", a.auth(a.channelsDeleteHandler))
	mux.HandleFunc("POST /api/v1/channels/order", a.auth(a.channelsOrderHandler))
	mux.HandleFunc("POST /api/v1/channels/models", a.auth(a.channelsModelsHandler))
	mux.HandleFunc("POST /api/v1/channels/test", a.auth(a.channelsTestHandler))
}

func (a *App) registerExtensionAndOCRRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/v1/extension/pair/request", a.extensionPairRequest)
	mux.HandleFunc("GET /api/v1/extension/pair/poll", a.extensionPairPoll)
	mux.HandleFunc("POST /api/v1/extension/pair/approve", a.auth(a.extensionPairApprove))
	mux.HandleFunc("POST /api/v1/extension/pair/reject", a.auth(a.extensionPairReject))
	mux.HandleFunc("POST /api/v1/extension/heartbeat", a.auth(a.extensionHeartbeat))
	mux.HandleFunc("POST /api/v1/extension/open-dir", a.auth(a.extensionOpenDir))
	mux.HandleFunc("GET /api/v1/ocr/status", a.auth(a.ocrStatus))
	mux.HandleFunc("POST /api/v1/ocr/install", a.auth(a.ocrInstall))
	mux.HandleFunc("POST /api/v1/ocr/delete", a.auth(a.ocrDelete))
	mux.HandleFunc("POST /api/v1/translate", a.auth(a.translateDesktop))
	mux.HandleFunc("POST /api/v1/translate/lookup", a.auth(a.translateLookup))
	mux.HandleFunc("POST /api/v1/translate/stream", a.auth(a.translateStream))
	mux.HandleFunc("POST /api/v1/translate/priority", a.auth(a.translatePriority))
	a.registerClientAdminRoutes(mux)
}

func (a *App) registerModelAndRuntimeRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/models", a.auth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"models": a.installedSnapshot(), "deployments": a.deploymentViews()})
	}))
	mux.HandleFunc("POST /api/v1/deployments", a.auth(a.putDeployment))
	mux.HandleFunc("POST /api/v1/deployments/prepare", a.auth(a.prepareDeployment))
	mux.HandleFunc("POST /api/v1/deployments/delete", a.auth(a.deleteDeployment))
	mux.HandleFunc("POST /api/v1/deployments/rollback", a.auth(a.rollbackDeployment))
	mux.HandleFunc("GET /api/v1/deployments/logs", a.auth(a.deploymentLogs))
	mux.HandleFunc("GET /api/v1/assets", a.auth(a.assetList))
	mux.HandleFunc("GET /api/v1/catalog", a.auth(a.catalogList))
	mux.HandleFunc("POST /api/v1/assets/install", a.auth(a.installAsset))
	mux.HandleFunc("POST /api/v1/models/delete", a.auth(a.modelsDelete))
	mux.HandleFunc("POST /api/v1/models/rollback", a.auth(a.modelsRollback))
	mux.HandleFunc("POST /api/v1/runtime/select", a.auth(a.runtimeSelect))
	mux.HandleFunc("POST /api/v1/runtime/start", a.auth(a.runtimeAction("start")))
	mux.HandleFunc("POST /api/v1/runtime/stop", a.auth(a.runtimeAction("stop")))
	mux.HandleFunc("POST /api/v1/runtime/fallback-cpu", a.auth(a.fallbackCPU))
	mux.HandleFunc("POST /api/v1/runtime/restart", a.auth(a.runtimeAction("restart")))
	mux.HandleFunc("POST /api/v1/runtime/rollback", a.auth(a.runtimeRollback))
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
		if !isDesktopInProcessRequest(r) {
			if _, ok := w.(http.Flusher); ok {
				w = &flushingRecordingWriter{recordingWriter: rw}
			} else {
				w = rw
			}
		} else {
			w = rw
		}
		started := time.Now()
		defer func() {
			// R-5: idle health probes and extension heartbeats must not write to manager.log in plugin mode.
			if a.root().isPluginMode() && (r.URL.Path == "/healthz" && (rw.status == 200 || rw.status == 503) ||
				r.URL.Path == "/api/v1/extension/heartbeat" && rw.status == 200) {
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
					"inProcess", isDesktopInProcessRequest(r),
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
