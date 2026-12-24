package app

import (
	"crypto/subtle"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

func (a *App) Handler() http.Handler {
	mux := http.NewServeMux()
	a.registerCoreRoutes(mux)
	a.registerStorageAndPackRoutes(mux)
	a.registerExtensionAndOCRRoutes(mux)
	a.registerModelAndRuntimeRoutes(mux)
	mux.HandleFunc("/", a.auth(a.routeProxy))
	return a.wrapMiddleware(mux)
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
	mux.HandleFunc("POST /api/v1/settings", a.auth(a.settings))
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
	mux.HandleFunc("POST /api/v1/cloud/test", a.auth(a.cloudTestHandler))
}

func (a *App) registerStorageAndPackRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/storage/temp", a.auth(a.storageTemp))
	mux.HandleFunc("POST /api/v1/storage/cleanup", a.auth(a.storageCleanup))
	mux.HandleFunc("GET /api/v1/storage/legacy", a.auth(a.legacyStorageStatusHandler))
	mux.HandleFunc("POST /api/v1/storage/legacy/cleanup", a.auth(a.legacyStorageCleanupHandler))
	mux.HandleFunc("GET /api/v1/store/status", a.auth(a.storeStatusHandler))
	mux.HandleFunc("POST /api/v1/cache/flush", a.auth(a.cacheFlushHandler))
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
}

func (a *App) registerExtensionAndOCRRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/v1/extension/pair/request", a.extensionPairRequest)
	mux.HandleFunc("GET /api/v1/extension/pair/poll", a.extensionPairPoll)
	mux.HandleFunc("POST /api/v1/extension/pair/approve", a.auth(a.extensionPairApprove))
	mux.HandleFunc("POST /api/v1/extension/pair/reject", a.auth(a.extensionPairReject))
	mux.HandleFunc("POST /api/v1/extension/pair/revoke", a.auth(a.extensionPairRevoke))
	mux.HandleFunc("POST /api/v1/extension/heartbeat", a.auth(a.extensionHeartbeat))
	mux.HandleFunc("POST /api/v1/extension/open-dir", a.auth(a.extensionOpenDir))
	mux.HandleFunc("GET /api/v1/ocr/status", a.auth(a.ocrStatus))
	mux.HandleFunc("POST /api/v1/ocr/install", a.auth(a.ocrInstall))
	mux.HandleFunc("POST /api/v1/ocr/delete", a.auth(a.ocrDelete))
	mux.HandleFunc("POST /api/v1/translate", a.auth(a.translateDesktop))
	mux.HandleFunc("POST /api/v1/translate/lookup", a.auth(a.translateLookup))
	mux.HandleFunc("POST /api/v1/translate/stream", a.auth(a.translateStream))
	mux.HandleFunc("POST /api/v1/translate/priority", a.auth(a.translatePriority))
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
		trace := r.Header.Get("traceparent")
		if !validTraceparent(trace) {
			trace = "00-" + randomToken()[:32] + "-" + randomToken()[:16] + "-01"
		}
		r.Header.Set("traceparent", trace)
		w.Header().Set("traceparent", trace)
		requestID := randomToken()[:16]
		w.Header().Set("X-Request-ID", requestID)
		rw := &recordingWriter{ResponseWriter: w}
		w = rw
		started := time.Now()
		defer func() {
			// R-5: idle health probes and extension heartbeats must not write to manager.log in plugin mode.
			if a.root().isPluginMode() && (r.URL.Path == "/healthz" && (rw.status == 200 || rw.status == 503) ||
				r.URL.Path == "/api/v1/extension/heartbeat" && rw.status == 200) {
				return
			}
			slog.Info("http.request", "traceId", trace[3:35], "spanId", trace[36:52], "requestId", requestID, "method", r.Method, "path", r.URL.Path, "status", rw.status, "durationMs", time.Since(started).Milliseconds())
		}()
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		ip := net.ParseIP(host)
		if host != "localhost" && (ip == nil || !ip.IsLoopback()) {
			fail(w, 403, "host_rejected")
			return
		}
		origin := r.Header.Get("Origin")
		if origin != "" {
			u, err := url.Parse(origin)
			allowed := false
			if err == nil {
				if u.Scheme == "chrome-extension" {
					allowed = a.allowedExtensionID(u.Host)
				} else if u.Host == r.Host && (u.Scheme == "http" || u.Scheme == "https") {
					allowed = true
				}
			}
			if !allowed {
				fail(w, 403, "origin_rejected")
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, traceparent, X-Request-ID, X-Mistral-UI")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Expose-Headers", "X-Request-ID, traceparent, X-Mistral-Model-Revision, Retry-After")
		}
		if r.Method == "OPTIONS" {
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

func (a *App) authorized(r *http.Request) bool {
	expected := a.token()
	if expected == "" {
		return false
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
		return false
	}
	if subtle.ConstantTimeCompare([]byte(token), []byte(expected)) != 1 {
		if !usedCookie && a.authorizedExtensionToken(r, token) {
			return true
		}
		return false
	}
	// Protect Cookie-authenticated state-changing requests against cross-port localhost CSRF (M-S13).
	if usedCookie && r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS" {
		if r.Header.Get("X-Mistral-UI") == "1" || r.Header.Get("Sec-Fetch-Site") == "same-origin" {
			return true
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			if u, err := url.Parse(origin); err == nil && u.Host == r.Host && (u.Scheme == "http" || u.Scheme == "https") {
				return true
			}
		}
		return false
	}
	return true
}

func (a *App) auth(f http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !a.authorized(r) {
			fail(w, 401, "invalid_token")
			return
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
