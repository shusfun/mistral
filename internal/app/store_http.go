package app

import (
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/safefs"
	"github.com/shusfun/mistral/internal/store"
)

var (
	localPolicyPrefixRe   = regexp.MustCompile(`^qingyi-paragraph-v\d+-`)
	localPolicyBareRe     = regexp.MustCompile(`^qingyi-paragraph-v\d+$`)
	localPolicyTVSuffixRe = regexp.MustCompile(`-tv\d+$`)
)

func isHexHashSegment(seg string) bool {
	if len(seg) < 16 {
		return false
	}
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func isHexHashModel(model string) bool {
	parts := strings.Split(strings.TrimSpace(model), ":")
	if len(parts) == 0 {
		return false
	}
	for _, p := range parts {
		if !isHexHashSegment(p) {
			return false
		}
	}
	return true
}

func formatCacheModelLabel(routeID, model, scope, currentLocalModel string) string {
	model = strings.TrimSpace(model)
	if routeID != "local" {
		return model
	}
	if model != "" && !isHexHashModel(model) {
		return model
	}
	if cur := strings.TrimSpace(currentLocalModel); cur != "" {
		return cur
	}
	base := store.BaseScopeWithoutGlossary(strings.TrimSpace(scope))
	if idx := strings.LastIndexByte(base, ':'); idx >= 0 && idx+1 < len(base) {
		policy := base[idx+1:]
		if !localPolicyBareRe.MatchString(policy) {
			cleaned := localPolicyPrefixRe.ReplaceAllString(policy, "")
			cleaned = localPolicyTVSuffixRe.ReplaceAllString(cleaned, "")
			cleaned = strings.TrimSpace(cleaned)
			if cleaned != "" && !isHexHashModel(cleaned) {
				return cleaned
			}
		}
	}
	return "local"
}

const (
	storeBadCloudCachePurgeMetaKey = "cloud_bad_cache_purge_version"
	cloudBadCachePurgeVersion      = "h1-v1"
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
	pendingMig := root.pendingScopeMigrations
	root.mu.Unlock()

	st, err := store.Open(filepath.Join(dir, "translation.sqlite3"), ValidTranslatedSegment)
	if err != nil {
		return nil
	}
	if budget > 0 {
		st.SetBudgetBytes(budget)
	}
	if len(pendingMig) > 0 {
		_, _ = st.MigrateLegacyScopes(pendingMig)
	}
	// One-time data repair (H1): scan and delete cached cloud refusals / non-translations once per marker version.
	customTerms := root.customProtectedTerms()
	if deleted, ran, purgeErr := st.PurgeBadCloudCache(cloudBadCachePurgeVersion, func(source, translation, targetLang string) bool {
		return looksLikeNonTranslationWithTerms(source, translation, targetLang, customTerms)
	}); purgeErr != nil {
		slog.Warn("store.bad_cloud_cache_purge_failed", "version", cloudBadCachePurgeVersion, "error", purgeErr)
	} else if ran {
		slog.Info("store.bad_cloud_cache_purged", "version", cloudBadCachePurgeVersion, "deleted", deleted)
	}

	st.SetUsageChangedHook(root.invalidateStoreStatusCache)
	root.mu.Lock()
	if root.store != nil {
		existing := root.store
		root.mu.Unlock()
		_ = st.Close()
		return existing
	}
	root.store = st
	root.pendingScopeMigrations = nil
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
	ss := st.Status()
	a.root().setStoreStatusCache(ss)
	writeJSON(w, 200, ss)
}

func (a *App) cacheStatsHandler(w http.ResponseWriter, _ *http.Request) {
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	raw, err := st.CacheStats()
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	root.mu.Lock()
	currentLocalModel := root.config.Model
	root.mu.Unlock()
	scopes := make([]map[string]any, 0, len(raw.Scopes))
	for _, sc := range raw.Scopes {
		rid, model := store.ParseScopeRouteAndModel(sc.Scope)
		item := map[string]any{
			"scope":   sc.Scope,
			"entries": sc.Entries,
			"bytes":   sc.Bytes,
			"hits":    sc.Hits,
			"misses":  sc.Misses,
		}
		if rid != "" {
			item["route_id"] = rid
		}
		if model != "" {
			item["model"] = model
		}
		if label := formatCacheModelLabel(rid, model, sc.Scope, currentLocalModel); label != "" {
			item["model_label"] = label
		}
		if sc.LastWrittenAt != nil && !sc.LastWrittenAt.IsZero() {
			item["last_written_at"] = sc.LastWrittenAt.UTC().Format("2006-01-02T15:04:05Z")
		}
		scopes = append(scopes, item)
	}
	writeJSON(w, 200, map[string]any{
		"budget_bytes": raw.BudgetBytes,
		"used_bytes":   raw.UsedBytes,
		"scopes":       scopes,
		"since":        raw.Since.UTC().Format("2006-01-02T15:04:05Z"),
	})
}

func (a *App) cacheClearHandler(w http.ResponseWriter, r *http.Request) {
	st := a.root().ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	var body struct {
		Scope   string `json:"scope"`
		RouteID string `json:"route_id"`
		Model   string `json:"model"`
		All     bool   `json:"all"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if status, code := decodeStrict(w, r, 1<<20, &body); status != 0 {
			fail(w, status, code)
			return
		}
	}
	cleared, vacuumed, err := st.ClearCache(store.ClearCacheOpts{
		Scope:   body.Scope,
		RouteID: body.RouteID,
		Model:   body.Model,
		All:     body.All,
	})
	if err != nil {
		if err.Error() == "invalid_clear_target" {
			fail(w, 400, err.Error())
			return
		}
		fail(w, 500, err.Error())
		return
	}
	a.root().invalidateStoreStatusCache()
	ss := st.Status()
	a.root().setStoreStatusCache(ss)
	a.root().notifyEventSubscribers()
	writeJSON(w, 200, map[string]any{
		"ok":       true,
		"cleared":  cleared,
		"vacuumed": vacuumed,
		"status":   ss,
	})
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
	ss := st.Status()
	a.root().setStoreStatusCache(ss)
	writeJSON(w, 200, ss)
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
	ss := st.Status()
	a.root().setStoreStatusCache(ss)
	writeJSON(w, 200, map[string]any{"manifest": m, "status": ss})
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
	if status, code := decodeStrict(w, r, 1<<20, &body); status != 0 {
		fail(w, status, code)
		return
	}
	if strings.TrimSpace(body.ID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	if err := st.ConfigurePack(strings.TrimSpace(body.ID), body.Enabled, body.Priority); err != nil {
		fail(w, 400, err.Error())
		return
	}
	ss := st.Status()
	a.root().setStoreStatusCache(ss)
	writeJSON(w, 200, ss)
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
		if status, code := decodeStrict(w, r, 1<<20, &body); status != 0 {
			fail(w, status, code)
			return
		}
		if strings.TrimSpace(body.ID) == "" {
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
		ss := st.Status()
		a.root().setStoreStatusCache(ss)
		writeJSON(w, 200, ss)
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
	if status, code := decodeStrict(w, r, 1<<20, &body); status != 0 {
		fail(w, status, code)
		return
	}
	normSrc := store.NormalizeSource(body.Source)
	if normSrc == "" {
		fail(w, 400, "translation_input_empty")
		return
	}
	if utf8.RuneCountInString(normSrc) > maxTranslationSegmentChars {
		fail(w, 400, "translation_segment_too_long")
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
		fail(w, 400, strings.ToLower(err.Error()))
		return
	}
	a.root().invalidateStoreStatusCache()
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
	if status, code := decodeStrict(w, r, 1<<20, &body); status != 0 {
		fail(w, status, code)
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
	ss := st.Status()
	a.root().setStoreStatusCache(ss)
	writeJSON(w, 200, ss)
}

func isStandardDataDir(currentDataDir string) bool {
	if strings.TrimSpace(currentDataDir) == "" {
		return false
	}
	base, err := os.UserConfigDir()
	if err != nil || base == "" {
		return false
	}
	stdDir := filepath.Join(base, "mistral")
	absStd, err := filepath.Abs(stdDir)
	if err != nil {
		return false
	}
	absCur, err := filepath.Abs(currentDataDir)
	if err != nil {
		return false
	}
	absStd = filepath.Clean(absStd)
	absCur = filepath.Clean(absCur)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(absStd, absCur)
	}
	return absStd == absCur
}

func legacyManagerDirPath(currentDataDir string) (string, bool) {
	if !isStandardDataDir(currentDataDir) {
		return "", false
	}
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
	if !isStandardDataDir(a.root().dataDir) {
		fail(w, 403, "legacy_cleanup_forbidden")
		return
	}
	var body struct {
		Confirm bool `json:"confirm"`
	}
	if status, code := decodeStrict(w, r, 4096, &body); status != 0 {
		fail(w, status, code)
		return
	}
	if !body.Confirm {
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
