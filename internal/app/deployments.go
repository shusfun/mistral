package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/shusfun/mistral/internal/catalog"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"time"
)

type Tuning struct {
	Context     int     `json:"context"`
	Sequences   int     `json:"sequences"`
	GPU         int     `json:"gpu_layers"`
	ISQ         string  `json:"isq,omitempty"`
	GPUUtil     float64 `json:"gpu_memory_utilization,omitempty"`
	KVCache     string  `json:"kv_cache,omitempty"`
	BatchTokens int     `json:"batch_tokens,omitempty"`
}
type Deployment struct {
	Repository      string `json:"repository,omitempty"`
	ID              string `json:"id"`
	Model           string `json:"model"`
	Version         string `json:"model_version,omitempty"`
	Backend         string `json:"backend"`
	AutoStart       bool   `json:"auto_start"`
	IdleMinutes     int    `json:"idle_minutes"`
	Tuning          Tuning `json:"tuning"`
	PreviousModel   string `json:"previous_model,omitempty"`
	PreviousVersion string `json:"previous_version,omitempty"`
}
type DeploymentView struct {
	Deployment
	Default     bool   `json:"default"`
	Status      State  `json:"status"`
	Revision    string `json:"model_revision"`
	Fingerprint string `json:"deployment_revision"`
	Path        string `json:"path"`
	ModelName   string `json:"model_name"`
	Port        int    `json:"port,omitempty"`
}

func (a *App) restoreDeployments() {
	for _, d := range a.config.Deployments {
		a.deployments[d.ID] = a.newDeployment(d)
	}
}
func (a *App) newDeployment(d Deployment) *App {
	c := a.config
	c.Deployments = nil
	c.Model = d.Model
	c.ModelVersion = d.Version
	c.Backend = d.Backend
	c.AutoStart = d.AutoStart
	c.IdleMinutes = d.IdleMinutes
	c.Tuning = d.Tuning
	return &App{parent: a, deploymentID: d.ID, addr: a.addr, dataDir: a.dataDir, storage: a.storage, config: c, installed: append([]Installed(nil), a.installed...), state: State{State: "stopped", UpdatedAt: time.Now().UTC()}, runtimeLog: newRingLogBuffer(defaultRingLogCapacity), closed: a.closed, client: a.client, catalog: a.catalog, cancels: map[string]context.CancelFunc{}}
}
func (a *App) children() []*App {
	a.mu.Lock()
	defer a.mu.Unlock()
	result := make([]*App, 0, len(a.deployments))
	for _, child := range a.deployments {
		result = append(result, child)
	}
	return result
}
func (a *App) resolveDeployment(id string) (*App, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if id == "" || id == "default" || id == a.config.Model {
		return a, nil
	}
	if a.parent != nil && id == a.deploymentID {
		return a, nil
	}
	if child := a.deployments[id]; child != nil {
		return child, nil
	}
	return nil, errors.New("deployment_unknown")
}
func (a *App) deploymentViews() []DeploymentView {
	a.mu.Lock()
	defaults := Deployment{ID: a.config.Model, Model: a.config.Model, Version: a.config.ModelVersion, Backend: a.config.Backend, AutoStart: a.config.AutoStart, IdleMinutes: a.config.IdleMinutes, Tuning: a.config.Tuning}
	if a.parent != nil {
		defaults.ID = a.deploymentID
	}
	defs := append([]Deployment{defaults}, a.config.Deployments...)
	a.mu.Unlock()
	result := make([]DeploymentView, 0, len(defs))
	for _, d := range defs {
		child, e := a.resolveDeployment(d.ID)
		if e != nil {
			continue
		}
		a.mu.Lock()
		in, ok := a.modelLocked(d.Model, d.Version)
		a.mu.Unlock()
		port := 0
		child.mu.Lock()
		s := child.state
		if child.engine != nil && child.engine.target != "" {
			if u, parseErr := url.Parse(child.engine.target); parseErr == nil {
				if p, convErr := strconv.Atoi(u.Port()); convErr == nil && p > 0 {
					port = p
				}
			}
		}
		child.mu.Unlock()
		revision, path, name := "", "", d.Model
		if ok {
			if d.Version == "" {
				d.Version = in.Version
			}
			revision = in.Version + ":" + in.SHA256
			path = in.Path
			name = in.Name
			if in.Repository != "" {
				name = in.Repository
			}
		}
		if s.CooldownUntil != nil && !time.Now().UTC().Before(*s.CooldownUntil) && s.State == "cooldown" {
			s.State = "failed"
			s.CooldownUntil = nil
		}
		fp := a.cachedDeploymentFingerprint(revision, d.Backend, d.Tuning)
		result = append(result, DeploymentView{Deployment: d, Default: child == a, Status: s, Revision: revision, Fingerprint: fp, Path: path, ModelName: name, Port: port})
	}
	sort.SliceStable(result, func(i, j int) bool { return result[i].ID < result[j].ID })
	return result
}

func (a *App) cachedDeploymentFingerprint(revision, backend string, tuning Tuning) string {
	root := a.root()
	type fpKey struct {
		revision string
		backend  string
		tuning   Tuning
	}
	keyStruct := fpKey{revision: revision, backend: backend, tuning: tuning}
	keyJSON, _ := json.Marshal(keyStruct)
	keyStr := string(keyJSON)

	root.deployFPMu.Lock()
	if root.deployFPCache != nil {
		if fp, ok := root.deployFPCache[keyStr]; ok {
			root.deployFPMu.Unlock()
			return fp
		}
	}
	root.deployFPMu.Unlock()

	b, _ := json.Marshal([]any{revision, backend, tuning})
	sum := sha256.Sum256(b)
	fp := hex.EncodeToString(sum[:])

	root.deployFPMu.Lock()
	if root.deployFPCache == nil || len(root.deployFPCache) >= 64 {
		root.deployFPCache = make(map[string]string, 8)
	}
	root.deployFPCache[keyStr] = fp
	root.deployFPMu.Unlock()
	return fp
}
func validateTuning(t Tuning) error {
	if t.GPUUtil < 0 || t.GPUUtil > 1 || t.BatchTokens < 0 || t.BatchTokens > 1048576 {
		return errors.New("invalid_tuning")
	}
	if t.KVCache != "" && !regexp.MustCompile(`^[1-9][0-9]{0,7}(MiB|GiB|tokens)$`).MatchString(t.KVCache) {
		return errors.New("invalid_kv_cache")
	}
	if t.Context < 0 || t.Context > 1048576 || t.Sequences < 0 || t.Sequences > 4096 || t.GPU < 0 || t.GPU > 100000 {
		return errors.New("invalid_tuning")
	}
	switch t.ISQ {
	case "", "Q4K", "Q6K", "Q8_0":
	default:
		return errors.New("invalid_isq")
	}
	return nil
}
func (a *App) putDeployment(w http.ResponseWriter, r *http.Request) {
	a.taskStart.Lock()
	defer a.taskStart.Unlock()
	var d Deployment
	if status, code := decodeStrict(w, r, 1<<20, &d); status != 0 {
		fail(w, status, code)
		return
	}
	if a.preparing(d.ID) {
		fail(w, 409, "deployment_busy")
		return
	}
	if !regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$`).MatchString(d.ID) || d.ID == "default" {
		fail(w, 400, "invalid_deployment_id")
		return
	}
	if d.Backend != "auto" && d.Backend != "cpu" && d.Backend != "cuda" && d.Backend != "metal" {
		fail(w, 400, "invalid_backend")
		return
	}
	if d.IdleMinutes < 0 || d.IdleMinutes > 1440 {
		fail(w, 400, "invalid_idle_minutes")
		return
	}
	if e := validateTuning(d.Tuning); e != nil {
		fail(w, 400, e.Error())
		return
	}
	if d.Repository != "" && !catalog.ValidRepository(d.Repository) {
		fail(w, 400, "invalid_repository")
		return
	}
	a.lifecycle.Lock()
	defer a.lifecycle.Unlock()
	a.mu.Lock()
	if d.ID == a.config.Model {
		a.mu.Unlock()
		fail(w, 409, "deployment_id_reserved")
		return
	}
	in, ok := a.modelLocked(d.Model, d.Version)
	if !ok {
		a.mu.Unlock()
		fail(w, 400, "model_not_installed")
		return
	}
	d.Version = in.Version
	oldChild := a.deployments[d.ID]
	if oldChild != nil {
		oldChild.lifecycle.Lock()
		defer oldChild.lifecycle.Unlock()
		oldChild.mu.Lock()
		running := oldChild.engine != nil
		oldChild.mu.Unlock()
		if running {
			a.mu.Unlock()
			fail(w, 409, "stop_before_switch")
			return
		}
	}
	prevSlice := append([]Deployment(nil), a.config.Deployments...)
	found := false
	for i, old := range a.config.Deployments {
		if old.ID == d.ID {
			d.PreviousModel, d.PreviousVersion = old.PreviousModel, old.PreviousVersion
			if old.Model != d.Model || old.Version != d.Version {
				d.PreviousModel, d.PreviousVersion = old.Model, old.Version
			}
			a.config.Deployments[i] = d
			found = true
		}
	}
	if !found {
		a.config.Deployments = append(a.config.Deployments, d)
	}
	nextChild := a.newDeployment(d)
	if oldChild != nil && oldChild.runtimeLog != nil {
		nextChild.runtimeLog = oldChild.runtimeLog
	}
	a.deployments[d.ID] = nextChild
	a.mu.Unlock()
	if a.save() != nil {
		// Roll back in-memory mutation when persistence fails (M-S23).
		a.mu.Lock()
		a.config.Deployments = prevSlice
		if oldChild != nil {
			a.deployments[d.ID] = oldChild
		} else {
			delete(a.deployments, d.ID)
		}
		a.mu.Unlock()
		fail(w, 500, "settings_write_failed")
		return
	}
	writeJSON(w, 200, map[string]any{"deployments": a.deploymentViews()})
}

func (a *App) rollbackDeployment(w http.ResponseWriter, r *http.Request) {
	var v struct {
		ID string `json:"id"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &v); status != 0 {
		fail(w, status, code)
		return
	}
	a.mu.Lock()
	var d Deployment
	for _, item := range a.config.Deployments {
		if item.ID == v.ID {
			d = item
			break
		}
	}
	a.mu.Unlock()
	if d.PreviousModel == "" {
		fail(w, 409, "previous_model_missing")
		return
	}
	d.Model, d.Version = d.PreviousModel, d.PreviousVersion
	b, _ := json.Marshal(d)
	next := r.Clone(r.Context())
	next.Body = io.NopCloser(bytes.NewReader(b))
	next.ContentLength = int64(len(b))
	a.putDeployment(w, next)
}
func (a *App) deleteDeployment(w http.ResponseWriter, r *http.Request) {
	a.taskStart.Lock()
	defer a.taskStart.Unlock()
	var v struct {
		ID string `json:"id"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &v); status != 0 {
		fail(w, status, code)
		return
	}
	if a.preparing(v.ID) {
		fail(w, 409, "deployment_busy")
		return
	}
	a.lifecycle.Lock()
	defer a.lifecycle.Unlock()
	a.mu.Lock()
	child := a.deployments[v.ID]
	if child == nil {
		a.mu.Unlock()
		fail(w, 404, "deployment_unknown")
		return
	}
	child.lifecycle.Lock()
	defer child.lifecycle.Unlock()
	child.mu.Lock()
	running := child.engine != nil
	child.mu.Unlock()
	if running {
		a.mu.Unlock()
		fail(w, 409, "stop_before_switch")
		return
	}
	delete(a.deployments, v.ID)
	for i, d := range a.config.Deployments {
		if d.ID == v.ID {
			a.config.Deployments = append(a.config.Deployments[:i], a.config.Deployments[i+1:]...)
			break
		}
	}
	a.mu.Unlock()
	_ = a.save()
	writeJSON(w, 200, map[string]bool{"ok": true})
}
func (a *App) runtimeAction(kind string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			ID    string `json:"id"`
			Model string `json:"model"`
		}
		if r.ContentLength != 0 {
			if status, code := decodeStrict(w, r, 1<<20, &v); status != 0 {
				fail(w, status, code)
				return
			}
		}
		if v.ID == "" {
			v.ID = v.Model
		}
		child, e := a.resolveDeployment(v.ID)
		if e != nil {
			fail(w, 404, e.Error())
			return
		}
		a.taskStart.Lock()
		defer a.taskStart.Unlock()
		canonical := v.ID
		if child == a {
			a.mu.Lock()
			canonical = a.config.Model
			a.mu.Unlock()
		}
		if a.preparing(canonical) {
			fail(w, 409, "deployment_busy")
			return
		}
		trace := r.Header.Get("traceparent")
		op := a.operation(kind, trace, func(ctx context.Context, id string) error {
			if kind == "stop" || kind == "restart" {
				child.stopEngine()
			}
			if kind != "stop" {
				child.resetCooldown()
				err := child.ensureEngine(ctx, trace)
				if b := child.stateSnapshot().Backend; b != "" && b != "auto" {
					a.changeOp(id, func(o *Operation) { o.Backend = b })
				}
				return err
			}
			return nil
		})
		op.DeploymentID = canonical
		a.changeOp(op.ID, func(o *Operation) { o.DeploymentID = canonical })
		writeJSON(w, 202, op)
	}
}
func (a *App) routeProxy(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/v1/models" {
		var models []map[string]any
		for _, d := range a.deploymentViews() {
			if d.Status.State == "running" {
				models = append(models, map[string]any{"id": d.ID, "object": "model", "owned_by": "local"})
			}
		}
		if models == nil {
			models = []map[string]any{}
		}
		writeJSON(w, 200, map[string]any{"object": "list", "data": models})
		return
	}
	id := r.URL.Query().Get("instance")
	if r.URL.Path == "/v1/chat/completions" {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			fail(w, http.StatusMethodNotAllowed, "method_not_allowed")
			return
		}
		b, e := io.ReadAll(http.MaxBytesReader(w, r.Body, 8<<20))
		var p struct {
			Model string `json:"model"`
		}
		if e != nil || json.Unmarshal(b, &p) != nil {
			fail(w, 400, "invalid_json")
			return
		}
		id = p.Model
		r.Body = io.NopCloser(bytes.NewReader(b))
		r.ContentLength = int64(len(b))
	}
	if id == "" {
		if c, e := r.Cookie("mistral_instance"); e == nil {
			id = c.Value
		}
	}
	if id == "" {
		id = uiSessionDeploymentFromRequest(r)
	}
	child, e := a.resolveDeployment(id)
	if e != nil {
		if fallbackID := uiSessionDeploymentFromRequest(r); fallbackID != "" && fallbackID != id {
			if fallbackChild, fallbackErr := a.resolveDeployment(fallbackID); fallbackErr == nil {
				child = fallbackChild
				id = fallbackID
				e = nil
			}
		}
	}
	if e != nil {
		fail(w, 404, e.Error())
		return
	}
	if r.URL.Query().Has("instance") {
		http.SetCookie(w, &http.Cookie{Name: "mistral_instance", Value: id, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
	}
	canonical := id
	if child == a {
		a.mu.Lock()
		canonical = a.config.Model
		a.mu.Unlock()
	}
	if a.preparing(canonical) {
		fail(w, 503, "deployment_busy")
		return
	}
	if child != a {
		installed := a.installedSnapshot()
		child.mu.Lock()
		child.installed = installed
		child.mu.Unlock()
	}
	child.proxy(w, r)
}
