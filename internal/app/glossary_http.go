package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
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

func parseSeedTextLines(text string) []store.CurateItemDecision {
	var out []store.CurateItemDecision
	for _, rawLine := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		en, dst, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		en = strings.TrimSpace(en)
		dst = strings.TrimSpace(dst)
		if en == "" || dst == "" {
			continue
		}
		keep := dst == "保留原文" || strings.EqualFold(dst, "keep_original")
		if keep {
			dst = ""
		}
		out = append(out, store.CurateItemDecision{
			EN:           en,
			Translation:  dst,
			KeepOriginal: keep,
			Confidence:   0.85,
		})
	}
	return out
}

func (a *App) glossaryImportHandler(w http.ResponseWriter, r *http.Request) {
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
	root.mu.Unlock()
	if defLang == "" {
		defLang = "zh-CN"
	}

	raw, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		fail(w, 400, "invalid_json")
		return
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		fail(w, 400, "glossary_invalid_entry")
		return
	}

	targetLang := strings.TrimSpace(r.URL.Query().Get("target_lang"))
	if targetLang == "" {
		targetLang = defLang
	}
	var items []store.CurateItemDecision

	ct := strings.ToLower(r.Header.Get("Content-Type"))
	if strings.Contains(ct, "text/plain") || (!strings.HasPrefix(trimmed, "{") && !strings.HasPrefix(trimmed, "[")) {
		items = parseSeedTextLines(trimmed)
	} else if strings.HasPrefix(trimmed, "[") {
		if err := json.Unmarshal(raw, &items); err != nil {
			fail(w, 400, "invalid_json")
			return
		}
	} else {
		var env struct {
			TargetLang string                     `json:"target_lang"`
			Format     string                     `json:"format"`
			Text       string                     `json:"text"`
			Entries    []store.CurateItemDecision `json:"entries"`
		}
		if err := json.Unmarshal(raw, &env); err != nil {
			fail(w, 400, "invalid_json")
			return
		}
		if strings.TrimSpace(env.TargetLang) != "" {
			targetLang = env.TargetLang
		}
		if env.Format == "text" || (env.Text != "" && len(env.Entries) == 0) {
			items = parseSeedTextLines(env.Text)
		} else {
			items = env.Entries
		}
	}

	if len(items) == 0 {
		fail(w, 400, "glossary_invalid_entry")
		return
	}
	added, skippedManual, skippedLimit, skippedInvalid, err := st.ImportSeedGlossary(targetLang, items)
	if err != nil {
		fail(w, 500, "storage_unavailable")
		return
	}
	if added > 0 {
		root.invalidateGlossaryCache()
	}
	writeJSON(w, 200, map[string]any{
		"ok":              true,
		"added":           added,
		"skipped_manual":  skippedManual,
		"skipped_limit":   skippedLimit,
		"skipped_invalid": skippedInvalid,
	})
}

func (a *App) glossaryCurateConfigHandler(w http.ResponseWriter, r *http.Request) {
	if !a.requireGlossaryAdmin(w, r) {
		return
	}
	root := a.root()
	var patch struct {
		Enabled        *bool    `json:"enabled"`
		ChannelID      *string  `json:"channel_id"`
		Model          *string  `json:"model"`
		Frequency      *string  `json:"frequency"`
		IntervalHours  *int     `json:"interval_hours"`
		ScheduleMode   *string  `json:"schedule_mode"`
		WindowStart    *string  `json:"window_start"`
		WindowEnd      *string  `json:"window_end"`
		DailyCallLimit *int     `json:"daily_call_limit"`
		AutoAdoptMode  *string  `json:"auto_adopt_mode"`
		ConfidenceMin  *float64 `json:"confidence_min"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &patch); status != 0 {
		fail(w, status, code)
		return
	}
	next := root.effectiveGlossaryCurateConfig()
	if patch.Enabled != nil {
		next.Enabled = *patch.Enabled
	}
	if patch.ChannelID != nil {
		next.ChannelID = strings.TrimSpace(*patch.ChannelID)
	}
	if patch.Model != nil {
		next.Model = strings.TrimSpace(*patch.Model)
	}
	if patch.Frequency != nil {
		next.Frequency = strings.TrimSpace(*patch.Frequency)
	}
	if patch.IntervalHours != nil {
		next.IntervalHours = *patch.IntervalHours
	}
	if patch.ScheduleMode != nil {
		next.ScheduleMode = strings.TrimSpace(*patch.ScheduleMode)
	}
	if patch.WindowStart != nil {
		next.WindowStart = strings.TrimSpace(*patch.WindowStart)
	}
	if patch.WindowEnd != nil {
		next.WindowEnd = strings.TrimSpace(*patch.WindowEnd)
	}
	if patch.DailyCallLimit != nil {
		next.DailyCallLimit = *patch.DailyCallLimit
		next.DailyCallLimitSet = true
	}
	if patch.AutoAdoptMode != nil {
		next.AutoAdoptMode = strings.TrimSpace(*patch.AutoAdoptMode)
	}
	if patch.ConfidenceMin != nil {
		next.ConfidenceMin = *patch.ConfidenceMin
	}
	if err := validateGlossaryCurateConfig(next); err != nil {
		fail(w, 400, err.Error())
		return
	}
	_, err := root.persistConfigChange(func(cfg *Config) (bool, func(*Config), error) {
		saved := next
		cfg.GlossaryCurate = &saved
		return true, func(live *Config) {
			cp := saved
			live.GlossaryCurate = &cp
		}, nil
	})
	if err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	root.wakeGlossaryCurate()
	writeJSON(w, 200, map[string]any{"ok": true, "curate_config": next})
}

func (a *App) glossaryCurateRunHandler(w http.ResponseWriter, r *http.Request) {
	if !a.requireGlossaryAdmin(w, r) {
		return
	}
	var req struct {
		Mode string `json:"mode"` // "" | "curate" | "review_pending" | "audit_active"
	}
	if r.Body != nil && r.ContentLength != 0 {
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
		if err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				fail(w, 413, "payload_too_large")
				return
			}
			fail(w, 400, "invalid_json")
			return
		}
		if len(bytes.TrimSpace(raw)) > 0 {
			d := json.NewDecoder(bytes.NewReader(raw))
			d.DisallowUnknownFields()
			if err := d.Decode(&req); err != nil {
				fail(w, 400, "invalid_json")
				return
			}
			if err := d.Decode(&struct{}{}); err != io.EOF {
				fail(w, 400, "invalid_json")
				return
			}
		}
	}
	req.Mode = strings.TrimSpace(req.Mode)
	if req.Mode != "" && req.Mode != "curate" && req.Mode != "review_pending" && req.Mode != "audit_active" {
		fail(w, 400, "invalid_json")
		return
	}
	root := a.root()
	op, started := root.triggerGlossaryCurateOperationOpts(r.Header.Get("traceparent"), CurateRunOptions{
		Manual:        true,
		ReviewPending: req.Mode == "review_pending",
		AuditActive:   req.Mode == "audit_active",
	})
	if !started {
		fail(w, 409, "glossary_curate_running")
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "operation": op})
}

func (a *App) glossaryBatchUndoHandler(w http.ResponseWriter, r *http.Request) {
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
		BatchID string `json:"batch_id"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	reverted, err := st.UndoGlossaryBatch(req.BatchID)
	if err != nil {
		if errors.Is(err, store.ErrGlossaryBatchMissing) {
			fail(w, 404, "glossary_batch_not_found")
			return
		}
		if errors.Is(err, store.ErrGlossaryBatchUndone) {
			fail(w, 409, "glossary_batch_already_undone")
			return
		}
		fail(w, 500, "storage_unavailable")
		return
	}
	root.invalidateGlossaryCache()
	writeJSON(w, 200, map[string]any{"ok": true, "reverted": reverted})
}

// 全局保护词（config.ProtectedTerms）的清洗上限，cleanProtectedTerms 与词库页编辑共用。
const (
	maxProtectedTerms     = 500
	maxProtectedTermBytes = 64
)
