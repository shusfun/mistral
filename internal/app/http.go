package app

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/shusfun/mistral/internal/catalog"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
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
		if g, ok := a.findClientGrantByBearer(r, token); ok {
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
	return extensionAllowedRoutes[path] ||
		path == "/api/v1/extension/pair/request" ||
		path == "/api/v1/extension/pair/poll"
}

func (a *App) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", a.health)
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/manage", http.StatusTemporaryRedirect)
	})
	mux.HandleFunc("GET /favicon.ico", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /manage", a.manage)
	mux.HandleFunc("GET /manage/", a.manage)
	mux.HandleFunc("POST /api/v1/session", a.session)
	mux.HandleFunc("POST /api/v1/session/exchange", a.sessionExchange)
	mux.HandleFunc("POST /api/v1/manager/quit", a.auth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 202, map[string]bool{"ok": true})
		go a.Close()
	}))
	mux.HandleFunc("POST /api/v1/ui-events", a.auth(a.uiEvents))
	mux.HandleFunc("GET /api/v1/status", a.auth(a.status))
	mux.HandleFunc("POST /api/v1/manager/show", a.auth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Route string `json:"route"`
		}
		if r.Body != nil && r.ContentLength != 0 {
			if status, code := decodeStrict(w, r, 4096, &body); status != 0 {
				fail(w, status, code)
				return
			}
		}
		route := normalizeManagerRouteAlias(body.Route)
		if route != "" && !validManagerRoutes[route] {
			fail(w, 400, "invalid_route")
			return
		}
		a.mu.Lock()
		d := a.desktop
		a.mu.Unlock()
		if d != nil {
			if route != "" {
				if sr, ok := d.(interface{ ShowRoute(string) }); ok {
					sr.ShowRoute(route)
				} else {
					d.Show()
				}
			} else {
				d.Show()
			}
			writeJSON(w, 200, map[string]any{"ok": true, "opened": "window"})
			return
		}
		if err := a.OpenBrowserRoute(route); err != nil {
			fail(w, http.StatusServiceUnavailable, "manager_window_unavailable")
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "opened": "browser"})
	}))
	mux.HandleFunc("GET /api/v1/recommend", a.auth(a.recommend))
	mux.HandleFunc("GET /api/v1/capabilities", a.auth(a.capabilities))
	mux.HandleFunc("GET /api/v1/models", a.auth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"models": a.installedSnapshot(), "deployments": a.deploymentViews()})
	}))
	mux.HandleFunc("POST /api/v1/deployments", a.auth(a.putDeployment))
	mux.HandleFunc("POST /api/v1/deployments/prepare", a.auth(a.prepareDeployment))
	mux.HandleFunc("POST /api/v1/deployments/delete", a.auth(a.deleteDeployment))
	mux.HandleFunc("POST /api/v1/deployments/rollback", a.auth(a.rollbackDeployment))
	mux.HandleFunc("GET /api/v1/deployments/logs", a.auth(a.deploymentLogs))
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
	mux.HandleFunc("POST /api/v1/extension/pair/request", a.extensionPairRequest)
	mux.HandleFunc("GET /api/v1/extension/pair/poll", a.extensionPairPoll)
	mux.HandleFunc("POST /api/v1/extension/pair/approve", a.auth(a.extensionPairApprove))
	mux.HandleFunc("POST /api/v1/extension/pair/reject", a.auth(a.extensionPairReject))
	mux.HandleFunc("POST /api/v1/extension/pair/revoke", a.auth(a.extensionPairRevoke))
	mux.HandleFunc("POST /api/v1/extension/heartbeat", a.auth(a.extensionHeartbeat))
	mux.HandleFunc("POST /api/v1/extension/open-dir", a.auth(func(w http.ResponseWriter, _ *http.Request) {
		if err := OpenFolderInFileManager(a.ExtensionDirectory()); err != nil {
			fail(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("GET /api/v1/ocr/status", a.auth(a.ocrStatus))
	mux.HandleFunc("POST /api/v1/ocr/install", a.auth(a.ocrInstall))
	mux.HandleFunc("POST /api/v1/ocr/delete", a.auth(a.ocrDelete))
	mux.HandleFunc("POST /api/v1/translate", a.auth(a.translateDesktop))
	mux.HandleFunc("POST /api/v1/translate/lookup", a.auth(a.translateLookup))
	mux.HandleFunc("POST /api/v1/translate/stream", a.auth(a.translateStream))
	mux.HandleFunc("POST /api/v1/translate/priority", a.auth(a.translatePriority))
	mux.HandleFunc("GET /api/v1/logs", a.auth(a.managerLogs))
	mux.HandleFunc("GET /api/v1/assets", a.auth(a.assetList))
	mux.HandleFunc("GET /api/v1/catalog", a.auth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"repositories": catalog.Repositories})
	}))
	mux.HandleFunc("POST /api/v1/assets/install", a.auth(a.installAsset))
	mux.HandleFunc("POST /api/v1/models/delete", a.auth(func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			ID      string `json:"id"`
			Version string `json:"version"`
		}
		if status, code := decodeStrict(w, r, 1<<20, &v); status != 0 {
			fail(w, status, code)
			return
		}
		if err := a.deleteModel(v.ID, v.Version); err != nil {
			fail(w, 409, err.Error())
			return
		}
		_ = a.save()
		a.root().invalidateTempStorageCache()
		a.root().notifyEventSubscribers()
		writeJSON(w, 200, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("POST /api/v1/models/rollback", a.auth(func(w http.ResponseWriter, r *http.Request) {
		a.lifecycle.Lock()
		defer a.lifecycle.Unlock()
		a.mu.Lock()
		if a.engine != nil {
			a.mu.Unlock()
			fail(w, 409, "stop_before_switch")
			return
		}
		_, found := a.modelLocked(a.config.PreviousModel, a.config.PreviousModelVersion)
		if !found {
			a.mu.Unlock()
			fail(w, 409, "previous_model_missing")
			return
		}
		a.config.Model, a.config.PreviousModel = a.config.PreviousModel, a.config.Model
		a.config.ModelVersion, a.config.PreviousModelVersion = a.config.PreviousModelVersion, a.config.ModelVersion
		a.mu.Unlock()
		if a.save() != nil {
			fail(w, 500, "settings_write_failed")
			return
		}
		a.root().notifyEventSubscribers()
		a.status(w, r)
	}))
	mux.HandleFunc("POST /api/v1/runtime/select", a.auth(func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			ID      string `json:"id"`
			Version string `json:"version"`
			Backend string `json:"backend"`
		}
		if status, code := decodeStrict(w, r, 1<<20, &v); status != 0 {
			fail(w, status, code)
			return
		}
		a.lifecycle.Lock()
		defer a.lifecycle.Unlock()
		a.mu.Lock()
		if a.engine != nil {
			a.mu.Unlock()
			fail(w, 409, "stop_before_switch")
			return
		}
		found := false
		for _, in := range a.installed {
			if in.Kind == "engine" && in.ID == v.ID && in.Version == v.Version && in.Backend == v.Backend {
				if a.config.Engine != in.Path {
					a.config.PreviousEngine = a.config.Engine
				}
				a.config.Engine = in.Path
				a.config.Backend = in.Backend
				a.config.EngineVersion = in.Version
				found = true
				break
			}
		}
		a.mu.Unlock()
		if !found {
			fail(w, 404, "engine_missing")
			return
		}
		if a.save() != nil {
			fail(w, 500, "settings_write_failed")
			return
		}
		a.root().notifyEventSubscribers()
		a.status(w, r)
	}))
	mux.HandleFunc("POST /api/v1/runtime/start", a.auth(a.runtimeAction("start")))
	mux.HandleFunc("POST /api/v1/runtime/stop", a.auth(a.runtimeAction("stop")))
	mux.HandleFunc("POST /api/v1/runtime/fallback-cpu", a.auth(a.fallbackCPU))
	mux.HandleFunc("POST /api/v1/runtime/restart", a.auth(a.runtimeAction("restart")))
	mux.HandleFunc("POST /api/v1/runtime/rollback", a.auth(func(w http.ResponseWriter, r *http.Request) {
		a.stopEngine()
		a.mu.Lock()
		if a.config.PreviousEngine == "" {
			a.mu.Unlock()
			fail(w, 409, "previous_engine_missing")
			return
		}
		a.config.Engine, a.config.PreviousEngine = a.config.PreviousEngine, a.config.Engine
		for _, in := range a.installed {
			if in.Path == a.config.Engine {
				a.config.EngineVersion = in.Version
				a.config.Backend = in.Backend
			}
		}
		a.mu.Unlock()
		_ = a.save()
		a.root().notifyEventSubscribers()
		writeJSON(w, 200, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("POST /api/v1/settings", a.auth(a.settings))
	mux.HandleFunc("POST /api/v1/token/rotate", a.auth(func(w http.ResponseWriter, r *http.Request) {
		a.mu.Lock()
		a.config.Token = randomToken()
		a.mu.Unlock()
		if err := a.save(); err != nil {
			fail(w, 500, "settings_write_failed")
			return
		}
		a.root().closeHTTPSSE()
		a.setCookie(w)
		writeJSON(w, 200, map[string]string{"token": a.token()})
	}))
	mux.HandleFunc("GET /api/v1/token", a.auth(func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]string{"token": a.token()}) }))
	mux.HandleFunc("GET /api/v1/devices", a.auth(a.devices))
	mux.HandleFunc("GET /api/v1/diagnostics", a.auth(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Disposition", `attachment; filename="mistral-diagnostics.json"`)
		writeJSON(w, 200, a.exportDiagnostics())
	}))
	mux.HandleFunc("GET /api/v1/events", a.auth(a.events))
	mux.HandleFunc("POST /api/v1/tasks/cancel", a.auth(func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			ID string `json:"id"`
		}
		if status, code := decodeStrict(w, r, 1<<20, &v); status != 0 {
			fail(w, status, code)
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": a.cancelOperation(v.ID)})
	}))
	mux.HandleFunc("POST /api/v1/update/check", a.auth(a.updateCheck))
	mux.HandleFunc("POST /api/v1/update/install", a.auth(a.updateInstall))
	mux.HandleFunc("POST /api/v1/update/restart", a.auth(a.updateRestart))
	mux.HandleFunc("/", a.auth(a.routeProxy))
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
				w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, traceparent, X-Request-ID, X-Mistral-UI")
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
				w.Header().Set("Access-Control-Expose-Headers", "X-Request-ID, traceparent, X-Mistral-Model-Revision, Retry-After")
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
		mux.ServeHTTP(w, r)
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
	expected := a.token()
	if expected == "" {
		return "", ""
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
		return "", ""
	}
	if subtle.ConstantTimeCompare([]byte(token), []byte(expected)) != 1 {
		if !usedCookie {
			if g, ok := a.authorizedExtensionGrant(r, token); ok {
				return "client", "grant:" + g.ID
			}
		}
		return "", ""
	}
	// Protect Cookie-authenticated state-changing requests against cross-port localhost CSRF (M-S13).
	if usedCookie && r.Method != "GET" && r.Method != "HEAD" && r.Method != "OPTIONS" {
		if r.Header.Get("X-Mistral-UI") == "1" || r.Header.Get("Sec-Fetch-Site") == "same-origin" {
			return "admin", "admin"
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			if u, ok := parseStrictOrigin(origin); ok && (u.Scheme == "http" || u.Scheme == "https") && strings.EqualFold(u.Host, r.Host) {
				return "admin", "admin"
			}
		}
		return "", ""
	}
	return "admin", "admin"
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
func (a *App) status(w http.ResponseWriter, r *http.Request) {
	if a.parent != nil {
		installed := a.parent.installedSnapshot()
		a.mu.Lock()
		a.installed = installed
		a.mu.Unlock()
	}
	if id := r.URL.Query().Get("model"); id != "" && a.parent == nil {
		child, e := a.resolveDeployment(id)
		if e != nil {
			fail(w, 404, e.Error())
			return
		}
		if child != a {
			child.status(w, r)
			return
		}
	}
	a.mu.Lock()
	c := a.config
	channelViews := make([]ChannelView, len(c.Channels))
	for i, ch := range c.Channels {
		channelViews[i] = channelToView(ch)
	}
	c.Token = ""
	c.Channels = nil
	c.ClientTokens = nil
	s := a.state
	recovered := a.recoveredFromBackup
	evicted := append([]string(nil), a.evictedDeployments...)
	a.mu.Unlock()
	if s.CooldownUntil != nil && !time.Now().UTC().Before(*s.CooldownUntil) && s.State == "cooldown" {
		s.State = "failed"
		s.CooldownUntil = nil
	}
	ops := a.operationSnapshot()
	revision := ""
	selectedBackend := c.Backend
	for _, in := range a.installedSnapshot() {
		if in.Kind == "engine" && in.Path == c.Engine && c.Backend == "auto" {
			selectedBackend = in.Backend
		}
		if in.Kind == "model" && in.ID == c.Model && (c.ModelVersion == "" || c.ModelVersion == in.Version) {
			revision = in.Version + ":" + in.SHA256
			if c.ModelVersion == "" {
				c.ModelVersion = in.Version
			}
		}
	}
	updateResult := a.cachedUpdateStatus()
	views := a.deploymentViews()
	fingerprint := ""
	for _, v := range views {
		if v.Model == c.Model {
			fingerprint = v.Fingerprint
			break
		}
	}
	var storeStat any
	if ss, ok := a.root().cachedStoreStatus(); ok {
		storeStat = ss
	}
	health := a.root().routeHealthSnapshot()
	resp := map[string]any{
		"status":                s,
		"settings":              c,
		"channels":              channelViews,
		"route_order":           c.RouteOrder,
		"cold_start_fastlane":   c.ColdStartFastlane,
		"cache_fallback_any":    c.CacheFallbackAny,
		"route_health":          health,
		"primary_route":         a.root().primaryRouteForRouting("", health),
		"recovered_from_backup": recovered,
		"evicted_deployments":   evicted,
		"temp_storage":          a.cachedTempStorage(),
		"translation_store":     storeStat,
		"extension":             a.root().extensionStatusSnapshotFor(a.isAdminRequest(r)),
		"extension_version":     a.root().ExtensionBundleVersion(),
		"ocr":                   a.root().ensureOCRSupervisor().Status(),
		"operations":            ops,
		"platform":              runtime.GOOS + "/" + runtime.GOARCH,
		"version":               Version,
		"instance":              a.instance(),
		"model_revision":        revision,
		"deployment_revision":   fingerprint,
		"deployments":           views,
		"endpoint":              "http://" + a.addr,
		"selected_backend":      selectedBackend,
		"update_result":         updateResult,
	}
	if UpdateRepository != "" {
		resp["update_release_url"] = "https://github.com/" + UpdateRepository + "/releases/latest"
	}
	writeJSON(w, 200, resp)
}
func (a *App) settings(w http.ResponseWriter, r *http.Request) {
	var v struct {
		Theme                 *string   `json:"theme"`
		Language              *string   `json:"language"`
		Backend               *string   `json:"backend"`
		Model                 *string   `json:"model"`
		ModelVersion          *string   `json:"model_version"`
		AutoStart             *bool     `json:"auto_start"`
		IdleMinutes           *int      `json:"idle_minutes"`
		Mirrors               *[]string `json:"mirrors"`
		AllowedExtensions     *[]string `json:"allowed_extensions"`
		MaxRunningDeployments *int      `json:"max_running_deployments"`
		ColdStartFastlane     *bool     `json:"cold_start_fastlane"`
		CacheFallbackAny      *bool     `json:"cache_fallback_any"`
		DefaultTargetLang     *string   `json:"default_target_lang"`
		ProtectedTerms        *[]string `json:"protected_terms"`
		CacheBudgetBytes      *int64    `json:"cache_budget_bytes"`
		ScreenshotHotkey      *string   `json:"screenshot_hotkey"`
		LaunchAtLogin         *bool     `json:"launch_at_login"`
		CloudImageConfirmed   *bool     `json:"cloud_image_confirmed"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &v); status != 0 {
		fail(w, status, code)
		return
	}
	if v.Theme != nil && *v.Theme != "system" && *v.Theme != "light" && *v.Theme != "dark" {
		fail(w, 400, "invalid_theme")
		return
	}
	if v.Language != nil && *v.Language != "zh-CN" && *v.Language != "en-US" {
		fail(w, 400, "invalid_language")
		return
	}
	if v.Backend != nil && *v.Backend != "cpu" && *v.Backend != "auto" && *v.Backend != "cuda" && *v.Backend != "metal" {
		fail(w, 400, "invalid_backend")
		return
	}
	if v.IdleMinutes != nil && (*v.IdleMinutes < 0 || *v.IdleMinutes > 1440) {
		fail(w, 400, "invalid_idle_minutes")
		return
	}
	if v.MaxRunningDeployments != nil && (*v.MaxRunningDeployments < 0 || *v.MaxRunningDeployments > 32) {
		fail(w, 400, "invalid_tuning")
		return
	}
	if v.CacheBudgetBytes != nil && (*v.CacheBudgetBytes < 32<<20 || *v.CacheBudgetBytes > 16<<30) {
		fail(w, 400, "invalid_cache_budget")
		return
	}
	if v.Mirrors != nil {
		for _, m := range *v.Mirrors {
			u, e := url.Parse(m)
			if e != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
				fail(w, 400, "invalid_mirror")
				return
			}
		}
	}
	a.lifecycle.Lock()
	defer a.lifecycle.Unlock()
	a.mu.Lock()
	if a.engine != nil && (v.Backend != nil && *v.Backend != a.config.Backend || v.Model != nil && *v.Model != a.config.Model || v.ModelVersion != nil && *v.ModelVersion != a.config.ModelVersion) {
		a.mu.Unlock()
		fail(w, 409, "stop_before_switch")
		return
	}
	resetCD := false
	if v.Model != nil {
		version := ""
		if v.ModelVersion != nil {
			version = *v.ModelVersion
		}
		selected, ok := a.modelLocked(*v.Model, version)
		if !ok {
			a.mu.Unlock()
			fail(w, 400, "model_not_installed")
			return
		}
		a.selectModelLocked(selected)
		resetCD = true
	}
	if v.Theme != nil {
		a.config.Theme = *v.Theme
	}
	if v.Language != nil {
		a.config.Language = *v.Language
	}
	if v.Backend != nil {
		a.config.Backend = *v.Backend
		a.state.DegradedCPU = false
		resetCD = true
	}
	if v.AutoStart != nil {
		a.config.AutoStart = *v.AutoStart
	}
	if v.IdleMinutes != nil {
		a.config.IdleMinutes = *v.IdleMinutes
	}
	if v.Mirrors != nil {
		a.config.Mirrors = *v.Mirrors
	}
	if v.AllowedExtensions != nil {
		a.config.AllowedExtensions = *v.AllowedExtensions
	}
	if v.MaxRunningDeployments != nil {
		a.config.MaxRunningDeployments = *v.MaxRunningDeployments
	}
	if v.ColdStartFastlane != nil {
		a.config.ColdStartFastlane = *v.ColdStartFastlane
	}
	if v.CacheFallbackAny != nil {
		a.config.CacheFallbackAny = *v.CacheFallbackAny
	}
	if v.DefaultTargetLang != nil && strings.TrimSpace(*v.DefaultTargetLang) != "" {
		a.config.DefaultTargetLang = NormalizeRuleLang(*v.DefaultTargetLang)
	}
	if v.ProtectedTerms != nil {
		a.config.ProtectedTerms = cleanProtectedTerms(*v.ProtectedTerms)
	}
	var updatedBudget int64
	if v.CacheBudgetBytes != nil {
		a.config.CacheBudgetBytes = *v.CacheBudgetBytes
		updatedBudget = *v.CacheBudgetBytes
	}
	if v.ScreenshotHotkey != nil {
		a.config.ScreenshotHotkey = strings.TrimSpace(*v.ScreenshotHotkey)
	}
	if v.LaunchAtLogin != nil {
		if err := setLaunchAtLogin(*v.LaunchAtLogin); err != nil {
			a.mu.Unlock()
			fail(w, 500, err.Error())
			return
		}
		a.config.LaunchAtLogin = *v.LaunchAtLogin
	}
	if v.CloudImageConfirmed != nil {
		a.config.CloudImageConfirmed = *v.CloudImageConfirmed
	}
	a.mu.Unlock()
	if resetCD {
		a.resetCooldown()
	}
	if updatedBudget > 0 {
		if st := a.root().ensureTranslationStore(); st != nil {
			st.SetBudgetBytes(updatedBudget)
			a.root().invalidateStoreStatusCache()
		}
	}
	if err := a.save(); err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	if v.Language != nil {
		a.mu.Lock()
		desktop := a.desktop
		a.mu.Unlock()
		if desktop != nil {
			desktop.RefreshMenus()
		}
	}
	a.root().notifyEventSubscribers()
	a.status(w, r)
}
func (a *App) events(w http.ResponseWriter, r *http.Request) {
	if isDesktopInProcessRequest(r) {
		fail(w, http.StatusNotImplemented, "streaming_unsupported")
		return
	}
	f, ok := w.(http.Flusher)
	if !ok {
		fail(w, http.StatusNotImplemented, "streaming_unsupported")
		return
	}
	isAdmin := a.isAdminRequest(r)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	sub, unsub := a.subscribeSSE(isAdmin)
	defer unsub()
	flushPending := func() bool {
		statusFrame, liveFrame, ping, closed := sub.drain()
		if closed {
			return false
		}
		wrote := false
		if statusFrame != nil {
			if _, err := w.Write(statusFrame); err != nil {
				return false
			}
			wrote = true
		}
		if liveFrame != nil {
			if _, err := w.Write(liveFrame); err != nil {
				return false
			}
			wrote = true
		}
		if ping && !wrote {
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return false
			}
			wrote = true
		}
		if wrote {
			f.Flush()
		}
		return true
	}
	if !flushPending() {
		return
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-a.closed:
			return
		case <-sub.notify:
			if !flushPending() {
				return
			}
		}
	}
}
func (a *App) assetList(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 35*time.Second)
	defer cancel()
	a.mu.Lock()
	backend := a.config.Backend
	a.mu.Unlock()
	if qBackend := r.URL.Query().Get("backend"); qBackend != "" {
		backend = qBackend
	}
	type modelResult struct {
		models []catalog.Asset
		err    error
	}
	result := make(chan modelResult, 1)
	go func() {
		models, e := a.catalogModels(ctx, r.URL.Query().Get("repository"), r.URL.Query().Get("refresh") == "1")
		result <- modelResult{models, e}
	}()
	engine, resolution, e := a.engineAssetWithResolution(ctx, backend)
	mr := <-result
	models, me := mr.models, mr.err
	errs := map[string]string{}
	if e != nil {
		errs["engine"] = e.Error()
	}
	if me != nil {
		errs["models"] = me.Error()
	}
	writeJSON(w, 200, map[string]any{
		"engine":            engine,
		"models":            models,
		"errors":            errs,
		"backend_requested": resolution.Requested,
		"backend_resolved":  resolution.Resolved,
		"backend_reason":    resolution.Reason,
		"backend_gpu":       resolution.GPUName,
	})
}
func (a *App) installAsset(w http.ResponseWriter, r *http.Request) {
	a.taskStart.Lock()
	defer a.taskStart.Unlock()
	var v struct {
		Kind       string `json:"kind"`
		ID         string `json:"id"`
		Repository string `json:"repository"`
		Backend    string `json:"backend"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &v); status != 0 {
		fail(w, status, code)
		return
	}
	if v.Kind != "engine" && v.Kind != "model" {
		fail(w, 400, "invalid_kind")
		return
	}
	a.mu.Lock()
	backend := a.config.Backend
	if v.Backend != "" {
		backend = v.Backend
	}
	a.mu.Unlock()
	if conflict, ok := a.exclusiveTaskConflict("install"); ok {
		failTaskConflict(w, conflict)
		return
	}
	trace := r.Header.Get("traceparent")
	op := a.operation("install", trace, func(ctx context.Context, id string) error {
		a.changeOp(id, func(o *Operation) {
			o.AssetKind = v.Kind
			o.AssetID = v.ID
			o.Repository = v.Repository
			o.Step = "checking"
		})
		var asset catalog.Asset
		var err error
		if v.Kind == "engine" {
			asset, err = a.engineAsset(ctx, backend)
		} else {
			var all []catalog.Asset
			all, err = a.catalogModels(ctx, v.Repository, false)
			for _, m := range all {
				if m.ID == v.ID {
					asset = m
				}
			}
			if err == nil && asset.ID == "" {
				return fmt.Errorf("model_unknown")
			}
		}
		if err != nil {
			return err
		}
		return a.install(ctx, id, asset)
	})
	writeJSON(w, 202, op)
}

func (a *App) managerLogs(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	dataDir := a.dataDir
	secrets := make([]string, 0, len(a.config.Channels)+len(a.config.ClientTokens)+1)
	if a.config.Token != "" {
		secrets = append(secrets, a.config.Token)
	}
	for _, ch := range a.config.Channels {
		if ch.APIKey != "" {
			secrets = append(secrets, ch.APIKey)
		}
	}
	for _, g := range a.config.ClientTokens {
		if g.Token != "" {
			secrets = append(secrets, g.Token)
		}
	}
	a.mu.Unlock()
	logs := readLogTailRedacted(filepath.Join(dataDir, "manager.log"), 64<<10, secrets)
	writeJSON(w, 200, map[string]string{"logs": logs})
}
func (a *App) devices(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	c := exec.CommandContext(ctx, nvidiaSMI(), "--query-gpu=name,driver_version,memory.total,memory.used", "--format=csv,noheader,nounits")
	setProcess(c)
	b, err := c.Output()
	devSummary := detectDevice(ctx)
	info := map[string]any{
		"os":              runtime.GOOS,
		"arch":            runtime.GOARCH,
		"cpu":             true,
		"metal":           runtime.GOOS == "darwin" && runtime.GOARCH == "arm64",
		"cuda":            err == nil,
		"memory":          "unknown",
		"memory_bytes":    devSummary.Total,
		"available_bytes": devSummary.Available,
		"gpus":            []any{},
		"gpu_details":     devSummary.GPUs,
	}
	info["cpu_cores"] = runtime.NumCPU()
	if runtime.GOOS == "windows" {
		info["vc_runtime"] = vcRuntimeAvailable()
	}
	if devSummary.Total > 0 {
		info["memory"] = fmt.Sprintf("%.1f GiB", float64(devSummary.Total)/(1<<30))
	}
	if devSummary.Available > 0 {
		info["memory_available"] = fmt.Sprintf("%.1f GiB", float64(devSummary.Available)/(1<<30))
	}
	if err == nil && strings.TrimSpace(string(b)) != "" {
		info["gpus"] = strings.Split(strings.TrimSpace(string(b)), "\n")
	} else {
		info["cuda_reason"] = "nvidia_driver_unavailable"
		if len(devSummary.GPUs) > 0 {
			lines := make([]string, 0, len(devSummary.GPUs))
			for _, g := range devSummary.GPUs {
				lines = append(lines, fmt.Sprintf("%s, %s, %d, 0", g.Name, g.Driver, g.Total>>20))
			}
			info["gpus"] = lines
		}
	}
	writeJSON(w, 200, info)
}
