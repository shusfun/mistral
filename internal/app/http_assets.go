package app

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/shusfun/mistral/internal/catalog"
)

func (a *App) managerShow(w http.ResponseWriter, _ *http.Request) {
	if a.root().isPluginMode() {
		fail(w, http.StatusConflict, "plugin_managed_ui")
		return
	}
	a.mu.Lock()
	d := a.desktop
	a.mu.Unlock()
	if d != nil {
		d.Show()
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) extensionOpenDir(w http.ResponseWriter, _ *http.Request) {
	extDir := a.ExtensionDirectory()
	if extDir == "" && a.root().isPluginMode() {
		fail(w, http.StatusConflict, "plugin_managed_extension")
		return
	}
	if err := OpenFolderInFileManager(extDir); err != nil {
		fail(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) catalogList(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, 200, map[string]any{"repositories": catalog.Repositories})
}

func (a *App) modelsDelete(w http.ResponseWriter, r *http.Request) {
	var v struct {
		ID      string `json:"id"`
		Version string `json:"version"`
	}
	if decode(w, r, &v) != nil {
		fail(w, 400, "invalid_json")
		return
	}
	if err := a.deleteModel(v.ID, v.Version); err != nil {
		fail(w, 409, err.Error())
		return
	}
	_ = a.save()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) modelsRollback(w http.ResponseWriter, r *http.Request) {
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
	a.status(w, r)
}

func (a *App) runtimeSelect(w http.ResponseWriter, r *http.Request) {
	var v struct {
		ID      string `json:"id"`
		Version string `json:"version"`
		Backend string `json:"backend"`
	}
	if decode(w, r, &v) != nil {
		fail(w, 400, "invalid_json")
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
	a.status(w, r)
}

func (a *App) runtimeRollback(w http.ResponseWriter, _ *http.Request) {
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
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) tokenRotate(w http.ResponseWriter, _ *http.Request) {
	a.mu.Lock()
	a.config.Token = randomToken()
	a.mu.Unlock()
	if err := a.save(); err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	a.setCookie(w)
	writeJSON(w, 200, map[string]string{"token": a.token()})
}

func (a *App) tasksCancel(w http.ResponseWriter, r *http.Request) {
	var v struct {
		ID string `json:"id"`
	}
	if decode(w, r, &v) != nil {
		fail(w, 400, "invalid_json")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": a.cancelOperation(v.ID)})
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
	engine, e := a.engineAsset(ctx, backend)
	mr := <-result
	models, me := mr.models, mr.err
	errs := map[string]string{}
	if e != nil {
		errs["engine"] = e.Error()
	}
	if me != nil {
		errs["models"] = me.Error()
	}
	writeJSON(w, 200, map[string]any{"engine": engine, "models": models, "errors": errs})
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
	if decode(w, r, &v) != nil {
		fail(w, 400, "invalid_json")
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
	for _, op := range a.operations {
		if (op.Kind == "install" || op.Kind == "update" || op.Kind == "fallback_cpu") && op.State == "running" {
			a.mu.Unlock()
			fail(w, 409, "installation_in_progress")
			return
		}
	}
	a.mu.Unlock()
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
