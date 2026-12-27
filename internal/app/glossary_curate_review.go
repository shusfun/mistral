package app

import (
	"context"
	"log/slog"
	"sort"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

func (a *App) runPendingReviewSync(ctx context.Context, opID string) CurateRunResult {
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}
	cfg := root.effectiveGlossaryCurateConfig()
	root.mu.Lock()
	targetLang := root.config.DefaultTargetLang
	root.mu.Unlock()
	if strings.TrimSpace(targetLang) == "" {
		targetLang = "zh-CN"
	}
	today := time.Now().Format("2006-01-02")

	pending, _, err := st.ListGlossary(store.GlossaryFilter{TargetLang: targetLang, Source: "pending"})
	if err != nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}
	if len(pending) == 0 {
		return CurateRunResult{SkippedReason: "no_pending"}
	}
	sort.Slice(pending, func(i, j int) bool { return pending[i].ID < pending[j].ID })

	ch, modelID, err := root.resolveCurateTarget(cfg)
	if err != nil {
		_, _ = st.RecordGlossaryBatchMetaWithModel(opID, targetLang, "skipped", "curate_model_unavailable", 0, 0, today, cfg.ChannelID, "", cfg.Model)
		return CurateRunResult{SkippedReason: "curate_model_unavailable", ChannelID: cfg.ChannelID, Model: cfg.Model}
	}
	chLabel := strings.TrimSpace(ch.Label)
	if chLabel == "" {
		chLabel = ch.ID
	}
	pendingByID := make(map[int64]store.GlossaryEntry, len(pending))
	for _, e := range pending {
		pendingByID[e.ID] = e
	}

	totalBatches := (len(pending) + curatePendingReviewBatchSize - 1) / curatePendingReviewBatchSize
	if totalBatches > curateManualMaxBatches {
		totalBatches = curateManualMaxBatches
	}
	root.changeOp(opID, func(o *Operation) {
		o.Step = "curating"
		o.Progress = 0
		o.Total = int64(totalBatches)
	})

	curateClient := statsClient{Key: "glossary_curate", Type: "glossary_curate", ID: "glossary_curate"}
	stats := root.ensureStats()
	br := root.ensureBreakers()
	chLim := root.ensureChannelLimiter(ch.ID)

	var allAdopt []store.PendingReviewAdoptItem
	var allRejectIDs []int64
	callsUsed := 0
	var lastErr string
	for bIdx := 0; bIdx < totalBatches; bIdx++ {
		if ctx.Err() != nil {
			lastErr = "cancelled"
			break
		}
		ok, isProbe := br.allow(ch.ID)
		if !ok {
			lastErr = "route_unavailable"
			break
		}
		start := bIdx * curatePendingReviewBatchSize
		end := start + curatePendingReviewBatchSize
		if end > len(pending) {
			end = len(pending)
		}
		batch := pending[start:end]
		validIDs := make(map[int64]bool, len(batch))
		for _, e := range batch {
			validIDs[e.ID] = true
		}
		prompt := buildPendingReviewPrompt(targetLang, batch)

		chSem := chLim.sem
		waiter := chSem.reserve(curateSemaphorePriority)
		if waitErr := chSem.wait(ctx, waiter); waitErr != nil {
			if isProbe {
				br.releaseProbe(ch.ID)
			}
			lastErr = "cancelled"
			break
		}
		res, _, _, callErr := root.callLLMChannelWithPromptOpts(ctx, ch, modelID, TranslationPrompt{User: prompt}, prompt, targetLang, "", true, true)
		if callErr != nil {
			if isPermanentRouteError(callErr) {
				br.recordPermanentDetail(ch.ID, callErr.Error(), routeErrorDetail(callErr, ch.APIKey))
			} else if isTransientRouteError(callErr) {
				br.recordTransientDetail(ch.ID, callErr.Error(), routeErrorDetail(callErr, ch.APIKey), routeErrorRetryAfter(callErr))
				if isAdaptiveBackoffError(callErr) && chLim.recordBackoff(br.cooldownUntil(ch.ID)) {
					root.notifyEventSubscribers()
				}
			} else if isProbe {
				br.releaseProbe(ch.ID)
			}
			chSem.release()
			callsUsed++
			stats.recordRequest(time.Now(), curateClient, ch.ID, modelID, 1)
			lastErr = callErr.Error()
			slog.Warn("glossary.pending_review_call_failed", "channel", ch.ID, "model", modelID, "error", callErr)
			break
		}
		br.recordSuccess(ch.ID)
		chSem.release()
		callsUsed++

		stats.recordRequest(time.Now(), curateClient, ch.ID, modelID, 1)
		_ = st.RecordUsage(store.UsageAttempt{
			Channel:          "cloud",
			ModelKey:         modelID,
			PromptTokens:     res.promptTokens,
			CompletionTokens: res.completionTokens,
			Chars:            0,
			Estimated:        res.estimated,
		})

		adopt, rejectIDs, pErr := parsePendingReviewJSON(res.text, validIDs)
		if pErr != nil {
			lastErr = pErr.Error()
			slog.Warn("glossary.pending_review_json_invalid", "channel", ch.ID, "model", modelID)
			continue
		}
		for _, it := range adopt {
			if orig, ok := pendingByID[it.ID]; ok && !isValidAutoGlossaryTerm(orig.EN, it.KeepOriginal) {
				allRejectIDs = append(allRejectIDs, it.ID)
				continue
			}
			allAdopt = append(allAdopt, it)
		}
		allRejectIDs = append(allRejectIDs, rejectIDs...)
		root.changeOp(opID, func(o *Operation) {
			o.Progress = int64(bIdx + 1)
			o.Total = int64(totalBatches)
		})
	}

	if len(allAdopt) == 0 && len(allRejectIDs) == 0 {
		status := "failed"
		if lastErr == "" {
			status = "done"
		}
		batchID, _ := st.RecordGlossaryBatchMetaWithModel(opID, targetLang, status, lastErr, callsUsed, 0, today, ch.ID, chLabel, modelID)
		return CurateRunResult{
			BatchID:      batchID,
			CallsUsed:    callsUsed,
			Candidates:   len(pending),
			Error:        lastErr,
			ChannelID:    ch.ID,
			ChannelLabel: chLabel,
			Model:        modelID,
		}
	}

	applied, err := st.ApplyPendingReviewBatch(ctx, store.PendingReviewBatchInput{
		OperationID:  opID,
		TargetLang:   targetLang,
		Adopt:        allAdopt,
		RejectIDs:    allRejectIDs,
		CallsUsed:    callsUsed,
		Day:          today,
		ChannelID:    ch.ID,
		ChannelLabel: chLabel,
		Model:        modelID,
	})
	if err != nil {
		return CurateRunResult{CallsUsed: callsUsed, Error: "storage_unavailable", ChannelID: ch.ID, ChannelLabel: chLabel, Model: modelID}
	}
	root.invalidateGlossaryCache()
	return CurateRunResult{
		BatchID:       applied.BatchID,
		AddedCount:    applied.AdoptedCount,
		RejectedCount: applied.RejectedCount,
		CallsUsed:     callsUsed,
		Candidates:    len(pending),
		ChannelID:     ch.ID,
		ChannelLabel:  chLabel,
		Model:         modelID,
	}
}

func (a *App) runActiveAuditSync(ctx context.Context, opID string) CurateRunResult {
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		return CurateRunResult{Error: "storage_unavailable", AuditActive: true}
	}
	cfg := root.effectiveGlossaryCurateConfig()
	root.mu.Lock()
	targetLang := root.config.DefaultTargetLang
	root.mu.Unlock()
	if strings.TrimSpace(targetLang) == "" {
		targetLang = "zh-CN"
	}
	today := time.Now().Format("2006-01-02")

	// Strictly select ONLY status == "active" && source == "auto" (NEVER touch manual or seed).
	rawAuto, _, err := st.ListGlossary(store.GlossaryFilter{TargetLang: targetLang, Source: "auto"})
	if err != nil {
		return CurateRunResult{Error: "storage_unavailable", AuditActive: true}
	}
	targets := make([]store.GlossaryEntry, 0, len(rawAuto))
	for _, e := range rawAuto {
		if e.Status == "active" && e.Source == "auto" {
			targets = append(targets, e)
		}
	}
	if len(targets) == 0 {
		return CurateRunResult{SkippedReason: "no_active_auto", AuditActive: true}
	}
	sort.Slice(targets, func(i, j int) bool { return targets[i].ID < targets[j].ID })

	ch, modelID, err := root.resolveCurateTarget(cfg)
	if err != nil {
		_, _ = st.RecordGlossaryBatchMetaWithModel(opID, targetLang, "skipped", "curate_model_unavailable", 0, 0, today, cfg.ChannelID, "", cfg.Model)
		return CurateRunResult{SkippedReason: "curate_model_unavailable", ChannelID: cfg.ChannelID, Model: cfg.Model, AuditActive: true}
	}
	chLabel := strings.TrimSpace(ch.Label)
	if chLabel == "" {
		chLabel = ch.ID
	}

	totalBatches := (len(targets) + curatePendingReviewBatchSize - 1) / curatePendingReviewBatchSize
	if totalBatches > curateManualMaxBatches {
		totalBatches = curateManualMaxBatches
	}
	root.changeOp(opID, func(o *Operation) {
		o.Step = "curating"
		o.Progress = 0
		o.Total = int64(totalBatches)
	})

	curateClient := statsClient{Key: "glossary_curate", Type: "glossary_curate", ID: "glossary_curate"}
	stats := root.ensureStats()
	br := root.ensureBreakers()
	chLim := root.ensureChannelLimiter(ch.ID)

	var allUpdate []store.ActiveAuditUpdateItem
	var allRejectIDs []int64
	rejectSeen := make(map[int64]bool)
	addReject := func(id int64) {
		if id > 0 && !rejectSeen[id] {
			rejectSeen[id] = true
			allRejectIDs = append(allRejectIDs, id)
		}
	}

	callsUsed := 0
	var lastErr string
	for bIdx := 0; bIdx < totalBatches; bIdx++ {
		if ctx.Err() != nil {
			lastErr = "cancelled"
			break
		}
		ok, isProbe := br.allow(ch.ID)
		if !ok {
			lastErr = "route_unavailable"
			break
		}
		start := bIdx * curatePendingReviewBatchSize
		end := start + curatePendingReviewBatchSize
		if end > len(targets) {
			end = len(targets)
		}
		batch := targets[start:end]
		validIDs := make(map[int64]bool, len(batch))
		byID := make(map[int64]store.GlossaryEntry, len(batch))
		for _, e := range batch {
			validIDs[e.ID] = true
			byID[e.ID] = e
		}
		prompt := buildActiveAuditPrompt(targetLang, batch)

		chSem := chLim.sem
		waiter := chSem.reserve(curateSemaphorePriority)
		if waitErr := chSem.wait(ctx, waiter); waitErr != nil {
			if isProbe {
				br.releaseProbe(ch.ID)
			}
			lastErr = "cancelled"
			break
		}
		res, _, _, callErr := root.callLLMChannelWithPromptOpts(ctx, ch, modelID, TranslationPrompt{User: prompt}, prompt, targetLang, "", true, true)
		if callErr != nil {
			if isPermanentRouteError(callErr) {
				br.recordPermanentDetail(ch.ID, callErr.Error(), routeErrorDetail(callErr, ch.APIKey))
			} else if isTransientRouteError(callErr) {
				br.recordTransientDetail(ch.ID, callErr.Error(), routeErrorDetail(callErr, ch.APIKey), routeErrorRetryAfter(callErr))
				if isAdaptiveBackoffError(callErr) && chLim.recordBackoff(br.cooldownUntil(ch.ID)) {
					root.notifyEventSubscribers()
				}
			} else if isProbe {
				br.releaseProbe(ch.ID)
			}
			chSem.release()
			callsUsed++
			stats.recordRequest(time.Now(), curateClient, ch.ID, modelID, 1)
			lastErr = callErr.Error()
			slog.Warn("glossary.active_audit_call_failed", "channel", ch.ID, "model", modelID, "error", callErr)
			break
		}
		br.recordSuccess(ch.ID)
		chSem.release()
		callsUsed++

		stats.recordRequest(time.Now(), curateClient, ch.ID, modelID, 1)
		_ = st.RecordUsage(store.UsageAttempt{
			Channel:          "cloud",
			ModelKey:         modelID,
			PromptTokens:     res.promptTokens,
			CompletionTokens: res.completionTokens,
			Chars:            0,
			Estimated:        res.estimated,
		})

		updates, rejectIDs, pErr := parseActiveAuditJSON(res.text, validIDs)
		if pErr != nil {
			lastErr = pErr.Error()
			slog.Warn("glossary.active_audit_json_invalid", "channel", ch.ID, "model", modelID)
			continue
		}
		for _, id := range rejectIDs {
			addReject(id)
		}
		updatedIDs := make(map[int64]bool, len(updates))
		for _, upd := range updates {
			orig := byID[upd.ID]
			if !isValidAutoGlossaryTerm(orig.EN, upd.KeepOriginal) {
				addReject(upd.ID)
				continue
			}
			updatedIDs[upd.ID] = true
			allUpdate = append(allUpdate, upd)
		}
		// Programmatic hard gate overrides AI "keep" or omissions for deterministic noise / invalid keep_original.
		for _, e := range batch {
			if rejectSeen[e.ID] || updatedIDs[e.ID] {
				continue
			}
			if !isValidAutoGlossaryTerm(e.EN, e.KeepOriginal) {
				addReject(e.ID)
			}
		}
		root.changeOp(opID, func(o *Operation) {
			o.Progress = int64(bIdx + 1)
			o.Total = int64(totalBatches)
		})
	}

	if len(allUpdate) == 0 && len(allRejectIDs) == 0 && lastErr != "" {
		batchID, _ := st.RecordGlossaryBatchMetaWithModel(opID, targetLang, "failed", lastErr, callsUsed, 0, today, ch.ID, chLabel, modelID)
		return CurateRunResult{
			BatchID:      batchID,
			CallsUsed:    callsUsed,
			Candidates:   len(targets),
			Error:        lastErr,
			ChannelID:    ch.ID,
			ChannelLabel: chLabel,
			Model:        modelID,
			AuditActive:  true,
		}
	}

	applied, err := st.ApplyActiveAuditBatch(store.ActiveAuditBatchInput{
		OperationID:  opID,
		TargetLang:   targetLang,
		Update:       allUpdate,
		RejectIDs:    allRejectIDs,
		CallsUsed:    callsUsed,
		Day:          today,
		ChannelID:    ch.ID,
		ChannelLabel: chLabel,
		Model:        modelID,
	})
	if err != nil {
		return CurateRunResult{CallsUsed: callsUsed, Error: "storage_unavailable", ChannelID: ch.ID, ChannelLabel: chLabel, Model: modelID, AuditActive: true}
	}
	root.invalidateGlossaryCache()
	return CurateRunResult{
		BatchID:       applied.BatchID,
		UpdatedCount:  applied.UpdatedCount,
		RejectedCount: applied.RejectedCount,
		CallsUsed:     callsUsed,
		Candidates:    len(targets),
		ChannelID:     ch.ID,
		ChannelLabel:  chLabel,
		Model:         modelID,
		AuditActive:   true,
	}
}
