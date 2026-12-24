package app

import (
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/shusfun/mistral/internal/safefs"
	"github.com/shusfun/mistral/internal/store"
)

func (a *App) ensureTranslationStore() *store.Store {
	root := a.root()
	root.mu.Lock()
	if root.store != nil {
		st := root.store
		root.mu.Unlock()
		return st
	}
	budget := root.config.CacheBudgetBytes
	dir := root.dataDir
	root.mu.Unlock()

	st, err := store.Open(filepath.Join(dir, "translation.sqlite3"), ValidTranslatedSegment)
	if err != nil {
		return nil
	}
	if budget > 0 {
		st.SetBudgetBytes(budget)
	}

	root.mu.Lock()
	if root.store != nil {
		existing := root.store
		root.mu.Unlock()
		_ = st.Close()
		return existing
	}
	root.store = st
	root.mu.Unlock()
	return st
}

func (a *App) ImportPackFile(path, trace string) (*store.PackManifest, error) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		return nil, os.ErrInvalid
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return st.ImportPackReader(io.LimitReader(f, 512<<20), filepath.Base(path), traceRoot(trace))
}

func (a *App) storeStatusHandler(w http.ResponseWriter, r *http.Request) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	writeJSON(w, 200, st.Status())
}

func (a *App) cacheFlushHandler(w http.ResponseWriter, r *http.Request) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	if err := st.Flush(); err != nil {
		fail(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, st.Status())
}

func (a *App) cacheClearHandler(w http.ResponseWriter, r *http.Request) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	if err := st.ClearModelCache(); err != nil {
		fail(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, st.Status())
}

func (a *App) usageClearHandler(w http.ResponseWriter, r *http.Request) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	if err := st.ClearUsage(); err != nil {
		fail(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, st.Status())
}

func (a *App) packsListHandler(w http.ResponseWriter, r *http.Request) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	list, err := st.ListPacks()
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"packs": list})
}

func (a *App) packsImportHandler(w http.ResponseWriter, r *http.Request) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	sourceURL := strings.TrimSpace(r.URL.Query().Get("source"))
	trace := traceRoot(r.Header.Get("traceparent"))
	reader := http.MaxBytesReader(w, r.Body, 256<<20)
	defer reader.Close()
	m, err := st.ImportPackReader(reader, sourceURL, trace)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"manifest": m, "status": st.Status()})
}

func (a *App) packsConfigureHandler(w http.ResponseWriter, r *http.Request) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	var body struct {
		ID       string `json:"id"`
		Enabled  *bool  `json:"enabled"`
		Priority *int   `json:"priority"`
	}
	if decode(w, r, &body) != nil || strings.TrimSpace(body.ID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	if err := st.ConfigurePack(strings.TrimSpace(body.ID), body.Enabled, body.Priority); err != nil {
		fail(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, st.Status())
}

func (a *App) packsActionHandler(action string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		st := a.root().ensureTranslationStore()
		if st == nil {
			fail(w, 500, "storage_unavailable")
			return
		}
		var body struct {
			ID string `json:"id"`
		}
		if decode(w, r, &body) != nil || strings.TrimSpace(body.ID) == "" {
			fail(w, 400, "invalid_json")
			return
		}
		id := strings.TrimSpace(body.ID)
		var err error
		switch action {
		case "rollback":
			_, err = st.RollbackPack(id)
		case "abort":
			err = st.AbortPack(id)
		case "delete":
			err = st.DeletePack(id)
		}
		if err != nil {
			fail(w, 400, err.Error())
			return
		}
		writeJSON(w, 200, st.Status())
	}
}

func (a *App) revisionsHandler(w http.ResponseWriter, r *http.Request) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	if r.Method == http.MethodGet {
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		items, err := st.ListRevisions(limit)
		if err != nil {
			fail(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"revisions": items})
		return
	}
	var body struct {
		Source      string `json:"source"`
		Translation string `json:"translation"`
		SourceLang  string `json:"source_lang"`
		TargetLang  string `json:"target_lang"`
		Domain      string `json:"domain"`
	}
	if decode(w, r, &body) != nil {
		fail(w, 400, "invalid_json")
		return
	}
	rev, unchanged, err := st.SaveRevision(store.RevisionEntry{
		Source:      body.Source,
		Translation: body.Translation,
		SourceLang:  body.SourceLang,
		TargetLang:  body.TargetLang,
		Domain:      body.Domain,
		TraceID:     traceRoot(r.Header.Get("traceparent")),
	})
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"revision": rev, "unchanged": unchanged})
}

func (a *App) revisionsHistoryHandler(w http.ResponseWriter, r *http.Request) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	q := r.URL.Query()
	items, err := st.RevisionHistory(q.Get("source"), q.Get("source_lang"), q.Get("target_lang"), q.Get("domain"))
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"history": items})
}

func (a *App) revisionsDeleteHandler(w http.ResponseWriter, r *http.Request) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	var body struct {
		Key   string `json:"key"`
		Clear bool   `json:"clear"`
	}
	if decode(w, r, &body) != nil {
		fail(w, 400, "invalid_json")
		return
	}
	var err error
	if body.Clear {
		err = st.ClearRevisions()
	} else {
		err = st.DeleteRevision(body.Key)
	}
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, st.Status())
}

func (a *App) cloudTestHandler(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var override struct {
		CloudServiceType *string `json:"cloud_service_type"`
		CloudAPIURL      *string `json:"cloud_api_url"`
		CloudAPIKey      *string `json:"cloud_api_key"`
		CloudModel       *string `json:"cloud_model"`
		DeepLURL         *string `json:"deepl_url"`
		DeepLKey         *string `json:"deepl_key"`
		TargetLang       *string `json:"target_lang"`
	}
	if r.ContentLength > 0 && decode(w, r, &override) != nil {
		fail(w, 400, "invalid_json")
		return
	}
	root.mu.Lock()
	cfg := root.config
	root.mu.Unlock()
	if override.CloudServiceType != nil && *override.CloudServiceType != "" {
		cfg.CloudServiceType = *override.CloudServiceType
	}
	if override.CloudAPIURL != nil {
		cfg.CloudAPIURL = strings.TrimSpace(*override.CloudAPIURL)
	}
	if override.CloudAPIKey != nil && strings.TrimSpace(*override.CloudAPIKey) != "" {
		cfg.CloudAPIKey = strings.TrimSpace(*override.CloudAPIKey)
	}
	if override.CloudModel != nil {
		cfg.CloudModel = strings.TrimSpace(*override.CloudModel)
	}
	if override.DeepLURL != nil {
		cfg.DeepLURL = strings.TrimSpace(*override.DeepLURL)
	}
	if override.DeepLKey != nil && strings.TrimSpace(*override.DeepLKey) != "" {
		cfg.DeepLKey = strings.TrimSpace(*override.DeepLKey)
	}
	tgt := cfg.DefaultTargetLang
	if override.TargetLang != nil && strings.TrimSpace(*override.TargetLang) != "" {
		tgt = strings.TrimSpace(*override.TargetLang)
	}
	if tgt == "" {
		tgt = "zh-CN"
	}
	tr, err := root.translateViaCloud(r.Context(), cfg, "Hello world.", tgt, r.Header.Get("traceparent"))
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "sample": tr, "provider": cloudModelLabel(cfg)})
}

func legacyManagerDirPath(currentDataDir string) (string, bool) {
	base, err := os.UserConfigDir()
	if err != nil || base == "" {
		return "", false
	}
	legacy := filepath.Join(base, "mistral-gui")
	absLegacy, err := filepath.Abs(legacy)
	if err != nil {
		return "", false
	}
	absCurrent, _ := filepath.Abs(currentDataDir)
	if strings.EqualFold(filepath.Clean(absLegacy), filepath.Clean(absCurrent)) {
		return "", false
	}
	info, err := os.Lstat(absLegacy)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return absLegacy, false
	}
	return absLegacy, true
}

func measureDirBytesBounded(dir string) int64 {
	var total int64
	count := 0
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		count++
		if count > 20000 {
			return fs.SkipAll
		}
		if d.Type().IsRegular() {
			if info, iErr := d.Info(); iErr == nil {
				total += info.Size()
			}
		}
		return nil
	})
	return total
}

func (a *App) legacyStorageStatusHandler(w http.ResponseWriter, _ *http.Request) {
	if a.root().isPluginMode() {
		fail(w, http.StatusConflict, "plugin_managed_storage")
		return
	}
	legacyPath, exists := legacyManagerDirPath(a.root().dataDir)
	var bytes int64
	if exists {
		bytes = measureDirBytesBounded(legacyPath)
	}
	writeJSON(w, 200, map[string]any{
		"exists": exists,
		"path":   legacyPath,
		"bytes":  bytes,
	})
}

func (a *App) legacyStorageCleanupHandler(w http.ResponseWriter, r *http.Request) {
	if a.root().isPluginMode() {
		fail(w, http.StatusConflict, "plugin_managed_storage")
		return
	}
	var body struct {
		Confirm bool `json:"confirm"`
	}
	if decode(w, r, &body) != nil || !body.Confirm {
		fail(w, 400, "confirmation_required")
		return
	}
	legacyPath, exists := legacyManagerDirPath(a.root().dataDir)
	if !exists || filepath.Base(legacyPath) != "mistral-gui" {
		writeJSON(w, 200, map[string]any{"removed": false, "bytes_freed": 0})
		return
	}
	freed := measureDirBytesBounded(legacyPath)
	if err := safefs.RemoveAll(legacyPath); err != nil {
		fail(w, 500, "cleanup_failed")
		return
	}
	writeJSON(w, 200, map[string]any{"removed": true, "bytes_freed": freed})
}
