package app

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

func (a *App) requireGlossaryAdmin(w http.ResponseWriter, r *http.Request) bool {
	if !a.isAdminRequest(r) {
		fail(w, http.StatusForbidden, "admin_required")
		return false
	}
	return true
}

func (a *App) glossaryListHandler(w http.ResponseWriter, r *http.Request) {
	if !a.requireGlossaryAdmin(w, r) {
		return
	}
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	root.mu.Lock()
	defLang := root.config.DefaultTargetLang
	protected := append([]string{}, root.config.ProtectedTerms...) // 空表也要回 []，前端靠它区分「空」和「没读到」
	root.mu.Unlock()
	if defLang == "" {
		defLang = "zh-CN"
	}
	lang := strings.TrimSpace(r.URL.Query().Get("target_lang"))
	if lang == "" {
		lang = defLang
	}
	source := strings.TrimSpace(r.URL.Query().Get("source"))
	q := strings.TrimSpace(r.URL.Query().Get("q"))

	entries, counts, err := st.ListGlossary(store.GlossaryFilter{
		TargetLang: lang,
		Source:     source,
		Query:      q,
	})
	if err != nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	// Deduplicate keep_original terms against ProtectedTerms for unified display.
	keepSet := make(map[string]bool)
	for _, e := range entries {
		if e.KeepOriginal {
			keepSet[e.ENNorm] = true
		}
	}
	dedupProtected := make([]string, 0, len(protected))
	for _, p := range protected {
		if !keepSet[store.NormalizeGlossaryTerm(p)] {
			dedupProtected = append(dedupProtected, p)
		}
	}
	curateState, _ := st.GetGlossaryCurateState()
	curateSchedule := root.curateScheduleSnapshot(time.Now(), curateState)
	stateView := map[string]any{
		"last_cache_created_at": curateState.LastCacheCreatedAt,
		"last_run_at":           curateState.LastRunAt,
		"daily_day":             curateState.DailyDay,
		"daily_calls":           curateState.DailyCalls,
		"total_runs":            curateState.TotalRuns,
	}
	for k, v := range curateSchedule {
		stateView[k] = v
	}
	batches, _ := st.ListGlossaryBatches(30)
	writeJSON(w, 200, map[string]any{
		"target_lang":            store.NormalizeTargetLang(lang),
		"entries":                entries,
		"counts":                 counts,
		"limit":                  store.MaxGlossaryEntries,
		"protected_terms":        dedupProtected,
		"protected_terms_global": protected,
		"protected_terms_limits": map[string]int{"max_items": maxProtectedTerms, "max_bytes": maxProtectedTermBytes},
		"curate_config":          root.effectiveGlossaryCurateConfig(),
		"curate_state":           stateView,
		"curate_schedule":        curateSchedule,
		"curate_models":          root.listCurateModelOptions(),
		"batches":                batches,
	})
}

func (a *App) glossarySaveHandler(w http.ResponseWriter, r *http.Request) {
	if !a.requireGlossaryAdmin(w, r) {
		return
	}
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	var req struct {
		ID           int64  `json:"id"`
		EN           string `json:"en"`
		TargetLang   string `json:"target_lang"`
		Translation  string `json:"translation"`
		KeepOriginal bool   `json:"keep_original"`
		Source       string `json:"source"`
		Status       string `json:"status"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if strings.TrimSpace(req.TargetLang) == "" {
		root.mu.Lock()
		req.TargetLang = root.config.DefaultTargetLang
		root.mu.Unlock()
		if req.TargetLang == "" {
			req.TargetLang = "zh-CN"
		}
	}
	src := strings.TrimSpace(req.Source)
	if src == "" {
		src = "manual"
	}
	stat := strings.TrimSpace(req.Status)
	if stat == "" {
		stat = "active"
	}
	entry, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
		ID:           req.ID,
		EN:           req.EN,
		TargetLang:   req.TargetLang,
		Translation:  req.Translation,
		KeepOriginal: req.KeepOriginal,
		Source:       src,
		Status:       stat,
		Confidence:   1.0,
	})
	if err != nil {
		if errors.Is(err, store.ErrGlossaryLimitReached) {
			fail(w, 400, "glossary_limit_reached")
			return
		}
		if errors.Is(err, store.ErrGlossaryInvalidInput) {
			fail(w, 400, "glossary_invalid_entry")
			return
		}
		if errors.Is(err, store.ErrGlossaryNotFound) {
			fail(w, 404, "glossary_entry_not_found")
			return
		}
		if errors.Is(err, store.ErrGlossaryTermExists) {
			fail(w, 409, "glossary_term_exists")
			return
		}
		fail(w, 500, "storage_unavailable")
		return
	}
	root.invalidateGlossaryCache()
	writeJSON(w, 200, map[string]any{"ok": true, "entry": entry})
}

func (a *App) glossaryDeleteHandler(w http.ResponseWriter, r *http.Request) {
	if !a.requireGlossaryAdmin(w, r) {
		return
	}
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	var req struct {
		ID int64 `json:"id"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if err := st.DeleteGlossaryEntry(req.ID); err != nil {
		if errors.Is(err, store.ErrGlossaryNotFound) {
			fail(w, 404, "glossary_entry_not_found")
			return
		}
		if errors.Is(err, store.ErrGlossaryTermExists) {
			fail(w, 409, "glossary_term_exists")
			return
		}
		fail(w, 500, "storage_unavailable")
		return
	}
	root.invalidateGlossaryCache()
	writeJSON(w, 200, map[string]any{"ok": true})
}

func (a *App) glossaryAdoptHandler(w http.ResponseWriter, r *http.Request) {
	if !a.requireGlossaryAdmin(w, r) {
		return
	}
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	var req struct {
		ID         int64  `json:"id"`
		All        bool   `json:"all"`
		TargetLang string `json:"target_lang"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if req.All {
		adopted, err := st.AdoptAllPendingGlossary(req.TargetLang)
		if err != nil {
			fail(w, 500, "storage_unavailable")
			return
		}
		root.invalidateGlossaryCache()
		writeJSON(w, 200, map[string]any{"ok": true, "adopted": adopted})
		return
	}
	if req.ID <= 0 {
		fail(w, 400, "glossary_invalid_entry")
		return
	}
	entry, err := st.AdoptGlossaryEntry(req.ID)
	if err != nil {
		if errors.Is(err, store.ErrGlossaryNotFound) {
			fail(w, 404, "glossary_entry_not_found")
			return
		}
		if errors.Is(err, store.ErrGlossaryLimitReached) {
			fail(w, 400, "glossary_limit_reached")
			return
		}
		fail(w, 500, "storage_unavailable")
		return
	}
	root.invalidateGlossaryCache()
	writeJSON(w, 200, map[string]any{"ok": true, "entry": entry})
}

func (a *App) glossaryRejectHandler(w http.ResponseWriter, r *http.Request) {
	if !a.requireGlossaryAdmin(w, r) {
		return
	}
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	var req struct {
		ID         int64  `json:"id"`
		All        bool   `json:"all"`
		TargetLang string `json:"target_lang"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if req.All {
		rejected, batchID, err := st.RejectAllPendingGlossary(req.TargetLang)
		if err != nil {
			fail(w, 500, "storage_unavailable")
			return
		}
		root.invalidateGlossaryCache()
		writeJSON(w, 200, map[string]any{"ok": true, "rejected": rejected, "batch_id": batchID})
		return
	}
	if req.ID <= 0 {
		fail(w, 400, "glossary_invalid_entry")
		return
	}
	entry, err := st.RejectGlossaryEntry(req.ID)
	if err != nil {
		if errors.Is(err, store.ErrGlossaryNotFound) {
			fail(w, 404, "glossary_entry_not_found")
			return
		}
		if errors.Is(err, store.ErrGlossaryTermExists) {
			fail(w, 409, "glossary_term_exists")
			return
		}
		fail(w, 500, "storage_unavailable")
		return
	}
	root.invalidateGlossaryCache()
	writeJSON(w, 200, map[string]any{"ok": true, "entry": entry})
}

const maxGlossaryBatchIDs = 500

func (a *App) glossaryBatchHandler(w http.ResponseWriter, r *http.Request) {
	if !a.requireGlossaryAdmin(w, r) {
		return
	}
	var req struct {
		IDs    []int64 `json:"ids"`
		Action string  `json:"action"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if req.Action != "adopt" && req.Action != "reject" && req.Action != "delete" {
		fail(w, http.StatusBadRequest, "invalid_json")
		return
	}
	if len(req.IDs) == 0 {
		fail(w, http.StatusBadRequest, "invalid_json")
		return
	}
	if len(req.IDs) > maxGlossaryBatchIDs {
		fail(w, http.StatusBadRequest, "glossary_batch_too_large")
		return
	}
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	done, failed, err := st.BatchGlossary(req.IDs, req.Action)
	if err != nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	if done > 0 {
		root.invalidateGlossaryCache()
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"done":   done,
		"failed": failed,
	})
}
