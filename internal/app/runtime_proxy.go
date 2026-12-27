package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"time"
)

func (a *App) writeCooldownError(w http.ResponseWriter) bool {
	a.mu.Lock()
	until := a.state.CooldownUntil
	last := a.state.LastFailure
	if until == nil || !time.Now().UTC().Before(*until) {
		a.mu.Unlock()
		return false
	}
	rem := int(math.Ceil(time.Until(*until).Seconds()))
	if rem < 1 {
		rem = 1
	}
	notify := a.state.State != "cooldown"
	a.state.State = "cooldown"
	a.mu.Unlock()
	if notify {
		a.root().notifyEventSubscribers()
	}
	payload := map[string]any{
		"code":                "runtime_cooldown",
		"retry_after_seconds": rem,
	}
	if last != nil {
		payload["last_failure"] = last
	}
	w.Header().Set("Retry-After", strconv.Itoa(rem))
	writeJSON(w, 503, map[string]any{"error": payload})
	return true
}

func (a *App) proxy(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/v1/") {
		fail(w, 404, "endpoint_unknown")
		return
	}
	if a.root().isUpdating() {
		fail(w, 503, "manager_updating")
		return
	}
	a.mu.Lock()
	auto := a.config.AutoStart
	p := a.engine
	running := p != nil
	if !running && !strings.HasPrefix(r.URL.Path, "/v1/") && r.URL.Path != "/ui" && !strings.HasPrefix(r.URL.Path, "/ui/") {
		a.mu.Unlock()
		fail(w, 404, "endpoint_unknown")
		return
	}
	// GET/HEAD requests never auto-start a stopped engine (M-S13).
	if !running && (r.Method == "GET" || r.Method == "HEAD") {
		a.mu.Unlock()
		fail(w, 503, "runtime_stopped")
		return
	}
	a.mu.Unlock()

	if !running && a.writeCooldownError(w) {
		return
	}
	if !running && !auto {
		fail(w, 503, "runtime_stopped")
		return
	}

	a.mu.Lock()
	a.state.Active++
	a.lastUse = time.Now()
	a.mu.Unlock()
	defer func() { a.mu.Lock(); a.state.Active--; a.lastUse = time.Now(); a.mu.Unlock() }()

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	if err := a.ensureEngine(ctx, r.Header.Get("traceparent")); err != nil {
		a.recordStatProxyFailure(r, "", err)
		if err.Error() == "runtime_cooldown" && a.writeCooldownError(w) {
			return
		}
		fail(w, 503, err.Error())
		return
	}
	a.mu.Lock()
	p = a.engine
	if p == nil {
		a.mu.Unlock()
		fail(w, 503, "engine_exited")
		return
	}
	a.state.Requests++
	a.lastUse = time.Now()
	a.mu.Unlock()
	var proxyStat *proxyStatTracker
	if r.URL.Path == "/v1/chat/completions" {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8<<20))
		var payload map[string]json.RawMessage
		if err != nil || json.Unmarshal(body, &payload) != nil {
			fail(w, 400, "invalid_json")
			return
		}
		var model string
		_ = json.Unmarshal(payload["model"], &model)
		statModel := model
		if statModel == "" {
			statModel = a.stateSnapshot().Model
		}
		if model == a.stateSnapshot().Model || model == a.deploymentID {
			payload["model"], _ = json.Marshal(p.modelID)
			body, _ = json.Marshal(payload)
		}
		proxyStat = a.newProxyStat(r, statModel, body)
		r.Body = io.NopCloser(bytes.NewReader(body))
		r.ContentLength = int64(len(body))
	}
	u, _ := url.Parse(p.target)
	proxy := httputil.NewSingleHostReverseProxy(u)
	old := proxy.Director
	proxy.Director = func(out *http.Request) {
		old(out)
		out.Header.Del("Authorization")
		out.Header.Del("Cookie")
		out.Host = u.Host
	}
	proxy.ModifyResponse = func(resp *http.Response) error {
		resp.Header.Set("X-Mistral-Model-Revision", a.stateSnapshot().Revision)
		proxyStat.noteStatus(resp.StatusCode)
		return nil
	}
	proxy.FlushInterval = -1
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		proxyStat.finish(502, "engine_connection_failed")
		fail(w, 502, "engine_connection_failed")
	}
	proxy.ServeHTTP(w, r)
	proxyStat.finish(0, "")
}

func (a *App) deploymentLogs(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	child, err := a.resolveDeployment(id)
	if err != nil {
		fail(w, 404, err.Error())
		return
	}
	child.mu.Lock()
	rlog := child.runtimeLog
	st := child.state
	child.mu.Unlock()
	text := ""
	if rlog != nil {
		text = rlog.String()
	}
	if r.URL.Query().Get("download") == "1" {
		safeName := id
		if safeName == "" {
			safeName = "default"
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s-engine.log"`, safeName))
		w.WriteHeader(200)
		_, _ = w.Write([]byte(text))
		return
	}
	writeJSON(w, 200, map[string]any{
		"id":           child.canonicalID(),
		"logs":         text,
		"last_failure": st.LastFailure,
	})
}
