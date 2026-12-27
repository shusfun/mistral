package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

func (a *App) triggerGlossaryCurateOperation(trace string) (Operation, bool) {
	return a.triggerGlossaryCurateOperationOpts(trace, CurateRunOptions{})
}

func (a *App) triggerGlossaryCurateOperationOpts(trace string, opts CurateRunOptions) (Operation, bool) {
	root := a.root()
	root.curateMu.Lock()
	if root.curateRunning {
		root.curateMu.Unlock()
		return Operation{}, false
	}
	root.curateRunning = true
	root.curateMu.Unlock()
	root.markLiveDirtyUrgent()

	op := root.operation("glossary_curate", trace, func(ctx context.Context, opID string) error {
		defer func() {
			root.curateMu.Lock()
			root.curateRunning = false
			root.curateMu.Unlock()
			root.markLiveDirtyUrgent()
		}()
		res := root.runGlossaryCurateSyncOpts(ctx, opID, opts)
		summary := formatCurateSummary(res)
		root.changeOp(opID, func(o *Operation) {
			o.Detail = summary
			if res.SkippedReason != "" {
				o.Step = res.SkippedReason
			} else if res.Error != "" {
				o.Step = "failed"
			} else {
				o.Step = "ready"
			}
		})
		if res.Error != "" {
			return errors.New(res.Error)
		}
		return nil
	})
	return op, true
}

func formatCurateSummary(res CurateRunResult) string {
	suffix := formatCurateModelSuffix(res.ChannelLabel, res.Model)
	switch res.SkippedReason {
	case "no_new_cache":
		return "无新缓存，无需整理" + suffix
	case "daily_limit_reached":
		return "已达每日调用上限，已跳过" + suffix
	case "curate_model_unavailable":
		return "整理模型不可用，已跳过" + suffix
	case "no_candidates":
		return "未发现新的高频候选术语" + suffix
	case "no_pending":
		return "没有待确认术语，无需审核" + suffix
	case "no_active_auto":
		return "没有可清洗的自动术语，无需清洗" + suffix
	}
	if res.AuditActive {
		if res.UpdatedCount > 0 || res.RejectedCount > 0 {
			return fmt.Sprintf("AI 清洗已生效术语：修订 %d 条、清理脏词 %d 条、用掉 %d 次调用%s", res.UpdatedCount, res.RejectedCount, res.CallsUsed, suffix)
		}
		return fmt.Sprintf("AI 清洗已生效术语：未发现脏词、用掉 %d 次调用%s", res.CallsUsed, suffix)
	}
	if res.RejectedCount > 0 {
		return fmt.Sprintf("已自动采纳 %d 条、驳回杂词 %d 条、用掉 %d 次调用%s", res.AddedCount+res.UpdatedCount, res.RejectedCount, res.CallsUsed, suffix)
	}
	return fmt.Sprintf("新增 %d 条、待确认 %d 条、用掉 %d 次调用%s", res.AddedCount+res.UpdatedCount, res.PendingCount, res.CallsUsed, suffix)
}

func (a *App) runGlossaryCurateSync(ctx context.Context, opID string) CurateRunResult {
	return a.runGlossaryCurateSyncOpts(ctx, opID, CurateRunOptions{})
}

func (a *App) runGlossaryCurateSyncOpts(ctx context.Context, opID string, opts CurateRunOptions) CurateRunResult {
	if opts.AuditActive {
		return a.runActiveAuditSync(ctx, opID)
	}
	if opts.ReviewPending {
		return a.runPendingReviewSync(ctx, opID)
	}
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}
	cfg := root.effectiveGlossaryCurateConfig()
	root.mu.Lock()
	targetLang := root.config.DefaultTargetLang
	protectedTerms := append([]string(nil), root.config.ProtectedTerms...)
	root.mu.Unlock()
	if strings.TrimSpace(targetLang) == "" {
		targetLang = "zh-CN"
	}
	today := time.Now().Format("2006-01-02")

	state, err := st.GetGlossaryCurateState()
	if err != nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}

	// Check new cloud-only cache entries FIRST using composite cursor so idle runs perform zero API calls and zero writes.
	cursor, err := st.GetGlossaryCursor()
	if err != nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}
	samples, nextCursor, err := st.ReadNewCacheSamplesPage(ctx, cursor, targetLang, curateMaxSamplesPerRun, true)
	if err != nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}
	if len(samples) == 0 {
		if opts.Manual {
			return root.runPendingReviewSync(ctx, opID)
		}
		return CurateRunResult{SkippedReason: "no_new_cache"}
	}

	// Check daily call limit for scheduled background runs; manual runs bypass daily limit with a per-run batch cap.
	maxBatches := curateManualMaxBatches
	if !opts.Manual {
		usedToday := 0
		if state.DailyDay == today {
			usedToday = state.DailyCalls
		}
		remaining := cfg.DailyCallLimit - usedToday
		if remaining <= 0 {
			_, _ = st.RecordGlossaryBatchMetaWithModel(opID, targetLang, "skipped", "daily_limit_reached", 0, 0, today, cfg.ChannelID, "", cfg.Model)
			return CurateRunResult{SkippedReason: "daily_limit_reached", ChannelID: cfg.ChannelID, Model: cfg.Model}
		}
		maxBatches = remaining
	}

	// Skip ALL existing glossary entries (manual, auto, seed, active, pending, rejected) to avoid re-mining and wasting calls.
	skipNorms := make(map[string]bool)
	if existing, _, lErr := st.ListGlossary(store.GlossaryFilter{TargetLang: targetLang}); lErr == nil {
		for _, e := range existing {
			skipNorms[e.ENNorm] = true
		}
	}
	if rejected, _, lErr := st.ListGlossary(store.GlossaryFilter{TargetLang: targetLang, Source: "rejected"}); lErr == nil {
		for _, e := range rejected {
			skipNorms[e.ENNorm] = true
		}
	}

	candidates := extractCurateCandidates(samples, protectedTerms, skipNorms)
	if len(candidates) == 0 {
		_, _ = st.RecordGlossaryBatchMetaWithModel(opID, targetLang, "skipped", "no_candidates", 0, nextCursor.CreatedAt, today, cfg.ChannelID, "", cfg.Model)
		_ = st.SetGlossaryCursor(nextCursor)
		if opts.Manual {
			if pending, _, pErr := st.ListGlossary(store.GlossaryFilter{TargetLang: targetLang, Source: "pending"}); pErr == nil && len(pending) > 0 {
				return root.runPendingReviewSync(ctx, opID)
			}
		}
		return CurateRunResult{SkippedReason: "no_candidates", ChannelID: cfg.ChannelID, Model: cfg.Model}
	}

	// Resolve selected curate model; NEVER fall back to another model if unavailable.
	ch, modelID, err := root.resolveCurateTarget(cfg)
	if err != nil {
		_, _ = st.RecordGlossaryBatchMetaWithModel(opID, targetLang, "skipped", "curate_model_unavailable", 0, 0, today, cfg.ChannelID, "", cfg.Model)
		return CurateRunResult{SkippedReason: "curate_model_unavailable", ChannelID: cfg.ChannelID, Model: cfg.Model}
	}
	chLabel := strings.TrimSpace(ch.Label)
	if chLabel == "" {
		chLabel = ch.ID
	}

	totalBatches := (len(candidates) + curateBatchSize - 1) / curateBatchSize
	if totalBatches > maxBatches {
		totalBatches = maxBatches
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

	var allDecisions []store.CurateItemDecision
	candByNorm := make(map[string]curateCandidate, len(candidates))
	for _, c := range candidates {
		candByNorm[c.ENNorm] = c
	}

	callsUsed := 0
	brokeEarly := false
	var lastErr string
	for bIdx := 0; bIdx < totalBatches; bIdx++ {
		if ctx.Err() != nil {
			lastErr = "cancelled"
			brokeEarly = true
			break
		}
		ok, isProbe := br.allow(ch.ID)
		if !ok {
			lastErr = "route_unavailable"
			brokeEarly = true
			break
		}
		start := bIdx * curateBatchSize
		end := start + curateBatchSize
		if end > len(candidates) {
			end = len(candidates)
		}
		batch := candidates[start:end]
		prompt := buildCuratePrompt(targetLang, batch)

		// Acquire channel semaphore at strictly lowest priority so translation is never blocked.
		chSem := chLim.sem
		waiter := chSem.reserve(curateSemaphorePriority)
		if waitErr := chSem.wait(ctx, waiter); waitErr != nil {
			if isProbe {
				br.releaseProbe(ch.ID)
			}
			lastErr = "cancelled"
			brokeEarly = true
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
			brokeEarly = true
			slog.Warn("glossary.curate_call_failed", "channel", ch.ID, "model", modelID, "error", callErr)
			break
		}
		br.recordSuccess(ch.ID)
		chSem.release()
		callsUsed++

		// Decouple curate calls from translation segment/char/window_1m/recent_segments stats.
		stats.recordRequest(time.Now(), curateClient, ch.ID, modelID, 1)
		_ = st.RecordUsage(store.UsageAttempt{
			Channel:          "cloud",
			ModelKey:         modelID,
			PromptTokens:     res.promptTokens,
			CompletionTokens: res.completionTokens,
			Chars:            0,
			Estimated:        res.estimated,
		})

		parsed, pErr := parseCurateJSON(res.text)
		if pErr != nil {
			lastErr = pErr.Error()
			slog.Warn("glossary.curate_json_invalid", "channel", ch.ID, "model", modelID)
			continue
		}
		for i := range parsed {
			if !isValidAutoGlossaryTerm(parsed[i].EN, parsed[i].KeepOriginal) {
				continue
			}
			norm := store.NormalizeGlossaryTerm(parsed[i].EN)
			if cand, ok := candByNorm[norm]; ok {
				parsed[i].Examples = cand.Examples
			}
			allDecisions = append(allDecisions, parsed[i])
		}
		root.changeOp(opID, func(o *Operation) {
			o.Progress = int64(bIdx + 1)
			o.Total = int64(totalBatches)
		})
	}

	if len(allDecisions) == 0 {
		status := "failed"
		if lastErr == "" {
			status = "done"
		}
		batchID, _ := st.RecordGlossaryBatchMetaWithModel(opID, targetLang, status, lastErr, callsUsed, 0, today, ch.ID, chLabel, modelID)
		return CurateRunResult{
			BatchID:      batchID,
			CallsUsed:    callsUsed,
			Candidates:   len(candidates),
			Error:        lastErr,
			ChannelID:    ch.ID,
			ChannelLabel: chLabel,
			Model:        modelID,
		}
	}

	in := store.CurateBatchInput{
		OperationID:   opID,
		TargetLang:    targetLang,
		Items:         allDecisions,
		AutoAdoptMode: cfg.AutoAdoptMode,
		ConfidenceMin: cfg.ConfidenceMin,
		CallsUsed:     callsUsed,
		Day:           today,
		ChannelID:     ch.ID,
		ChannelLabel:  chLabel,
		Model:         modelID,
	}
	// Only advance the composite cursor when every planned batch completed cleanly;
	// on early break, keep the cursor intact so unprocessed batches are never skipped.
	if !brokeEarly {
		curCopy := nextCursor
		in.Cursor = &curCopy
		in.CursorMS = nextCursor.CreatedAt
	}
	applied, err := st.ApplyCurateBatch(ctx, in)
	if err != nil {
		return CurateRunResult{CallsUsed: callsUsed, Error: "storage_unavailable", ChannelID: ch.ID, ChannelLabel: chLabel, Model: modelID}
	}
	root.invalidateGlossaryCache()
	return CurateRunResult{
		BatchID:      applied.BatchID,
		AddedCount:   applied.AddedCount,
		UpdatedCount: applied.UpdatedCount,
		PendingCount: applied.PendingCount,
		CallsUsed:    callsUsed,
		Candidates:   len(candidates),
		ChannelID:    ch.ID,
		ChannelLabel: chLabel,
		Model:        modelID,
	}
}
