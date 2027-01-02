package app

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/store"
)

const (
	maxTranslationSegments     = 256
	maxTranslationSegmentChars = 8000
	maxTranslationTotalChars   = 64000
	maxImageFileBytes          = 16 << 20
)

func (a *App) translateDesktop(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	trace := r.Header.Get("traceparent")
	started := time.Now()
	logStage := func(phase, outcome string, index int) {
		traceID := ""
		if validTraceparent(trace) {
			traceID = trace[3:35]
		}
		slog.Info("translation.stage", "traceId", traceID, "phase", phase, "outcome", outcome, "segment", index, "durationMs", time.Since(started).Milliseconds(), "code.file.path", "internal/app/translate.go", "code.function.name", "translateDesktop")
	}
	logStage("translate.start", "started", -1)
	var req TranslateRequest
	if status, code := decodeCompat(w, r, 24<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}

	root.mu.Lock()
	cfg := root.config
	root.mu.Unlock()

	explicitModel := strings.TrimSpace(req.Model)
	if explicitModel != "" {
		if _, err := root.resolveDeployment(explicitModel); err != nil {
			fail(w, 404, "deployment_unknown")
			return
		}
	}

	routing := strings.TrimSpace(req.Routing)
	if routing != "" && routing != "local-first" && routing != "local-only" && routing != "cloud-only" && routing != "auto" {
		fail(w, 400, "invalid_routing")
		return
	}
	explicitLocalOnly := routing == "local-only"
	if explicitLocalOnly && !isLocalRouteEnabled(cfg) {
		fail(w, 503, "local_route_disabled")
		return
	}
	if req.ReadyOnly && routing != "cloud-only" {
		routing = "local-only"
	}
	scopes, routes, planTarget := root.resolveRoutePlan(routing, req.Model)
	cloudConfigured := false
	for _, rt := range routes {
		if rt.kind != "local" {
			cloudConfigured = true
			break
		}
	}
	hasImageBase64 := strings.TrimSpace(req.ImageBase64) != ""
	hasImagePath := strings.TrimSpace(req.ImagePath) != ""
	if hasImageBase64 && hasImagePath {
		fail(w, 400, "invalid_json")
		return
	}
	if hasImagePath && !a.isAdminRequest(r) {
		fail(w, 403, "insufficient_scope")
		return
	}
	imageInput := hasImageBase64 || hasImagePath
	imageDerived := imageInput || req.OCRDerived
	canSendCloud := func() bool {
		root.mu.Lock()
		defer root.mu.Unlock()
		return !imageDerived || root.config.CloudImageConfirmed || (req.ConfirmCloudImage && !req.ReadyOnly)
	}
	cloudConfirmationRequired := false
	var confirmCloudSave bool
	defer func() {
		if confirmCloudSave {
			_ = root.save()
		}
	}()
	translateCloudRoute := func(rt routeEntry, source, targetLang string, matchedGlossary []store.GlossaryEntry, segStat *segmentStatTracker) (string, string, error) {
		if imageDerived && req.ConfirmCloudImage && !req.ReadyOnly && !confirmCloudSave {
			root.mu.Lock()
			if !root.config.CloudImageConfirmed {
				root.config.CloudImageConfirmed = true
				confirmCloudSave = true
			}
			root.mu.Unlock()
			if confirmCloudSave {
				logStage("ocr.privacy_confirmation", "accepted", -1)
			}
		}
		br := root.ensureBreakers()
		ok, isProbe := br.allow(rt.id)
		if !ok {
			return "", "", errors.New("route_unavailable")
		}
		chLim := root.ensureChannelLimiter(rt.id)
		chSem := chLim.sem
		waiter := chSem.reserve(0)
		if err := chSem.wait(r.Context(), waiter); err != nil {
			if isProbe {
				br.releaseProbe(rt.id)
			}
			return "", "", errors.New("cancelled")
		}
		defer chSem.release()
		callStarted := time.Now()
		tr, _, detectedLang, callsMade, err := root.translateViaChannelWithGlossaryCalls(r.Context(), rt.channel, "", source, targetLang, trace, matchedGlossary)
		callElapsed := time.Since(callStarted)
		if segStat != nil && callsMade > 0 {
			segStat.req(rt.id, rt.model, callsMade)
		}
		if err != nil {
			if isPermanentRouteError(err) {
				br.recordPermanentDetail(rt.id, err.Error(), routeErrorDetail(err, rt.channel.APIKey))
			} else if isTransientRouteError(err) {
				br.recordTransientDetail(rt.id, err.Error(), routeErrorDetail(err, rt.channel.APIKey), routeErrorRetryAfter(err))
				if isAdaptiveBackoffError(err) && chLim.recordBackoff(br.cooldownUntil(rt.id)) {
					root.notifyEventSubscribers()
				}
			} else if isProbe {
				br.releaseProbe(rt.id)
			}
			return "", "", err
		}
		br.recordSuccessLatency(rt.id, callElapsed)
		if chLim.recordSuccess() {
			root.notifyEventSubscribers()
		}
		return tr, detectedLang, nil
	}

	srcLang := NormalizeRuleLang(req.SourceLang)
	tgtLang := NormalizeRuleLang(req.TargetLang)
	if tgtLang == "auto" || tgtLang == "*" {
		if strings.TrimSpace(cfg.DefaultTargetLang) != "" {
			tgtLang = NormalizeRuleLang(cfg.DefaultTargetLang)
		} else {
			tgtLang = "zh-CN"
		}
	}
	var target *App
	var process *engineProcess
	var localErr error
	var startDone chan error
	var startCancel context.CancelFunc
	var localPrepared, reserved bool
	defer func() {
		if startCancel != nil {
			startCancel()
		}
		if reserved {
			target.releaseTranslationEngine()
		}
	}()
	prepareLocal := func() {
		if localPrepared {
			return
		}
		localPrepared = true
		target, localErr = root.resolveDeployment(req.Model)
		if localErr != nil {
			return
		}
		process, localErr = target.reserveTranslationEngine(req.ReadyOnly)
		if localErr != nil {
			return
		}
		reserved = true
		if process == nil {
			var startCtx context.Context
			startCtx, startCancel = context.WithCancel(r.Context())
			startDone = make(chan error, 1)
			go func() { startDone <- target.ensureEngine(startCtx, trace) }()
		}
	}
	firstInference := true
	translateLocal := func(source string, index int) (string, string, error) {
		prepareLocal()
		if startDone != nil {
			localErr = <-startDone
			startDone = nil
			target.mu.Lock()
			process = target.engine
			target.mu.Unlock()
			if localErr == nil && process == nil {
				localErr = errors.New("engine_exited")
			}
		}
		if localErr != nil {
			return "", "", localErr
		}
		inferenceStarted := time.Now()
		translated, model, err := target.translateLocalSegment(r.Context(), process, source, tgtLang, trace)
		if firstInference {
			outcome := "success"
			if err != nil {
				outcome = err.Error()
			}
			slog.Info("translation.first_inference", "traceId", traceRoot(trace), "outcome", outcome, "segment", index, "durationMs", time.Since(inferenceStarted).Milliseconds(), "code.file.path", "internal/app/translate.go", "code.function.name", "translateDesktop")
			firstInference = false
		}
		return translated, model, err
	}

	inputText := strings.TrimSpace(req.Text)
	var ocrText string
	var ocrRawText string
	var ocrMs int64
	var imageDataURL string
	var builtParagraphs []OCRParagraph
	rawLineCount := 0

	if imageInput {
		imgBytes, previewURL, status, code := decodeTranslateImageInputDirs(strings.TrimSpace(req.ImageBase64), strings.TrimSpace(req.ImagePath), root.sensitiveStorageDirs(), req.IncludeImagePreview)
		if status != 0 {
			fail(w, status, code)
			return
		}
		imageDataURL = previewURL
		imgW, imgH := decodeImageDimensions(imgBytes)
		if !req.ReadyOnly && root.shouldWarmLocal(routing, planTarget) && imgW > 0 && imgH > 0 {
			prepareLocal()
			if startDone != nil {
				logStage("model.ocr_overlap", "started", -1)
			}
		}
		logStage("ocr.recognize", "started", -1)
		lines, elapsed, err := root.ensureOCRSupervisor().Recognize(r.Context(), imgBytes)
		if err != nil {
			logStage("ocr.recognize", "failed", -1)
			fail(w, 503, err.Error())
			return
		}
		logStage("ocr.recognize", "success", -1)
		ocrParas, mergedTxt, rawTxt, lineCnt := SegmentOCRLines(lines, imgW, imgH, req.PreserveLines)
		ocrText = mergedTxt
		ocrRawText = rawTxt
		ocrMs = elapsed
		if ocrText == "" && inputText == "" {
			fail(w, 422, "ocr_empty_text")
			return
		}
		if inputText == "" {
			builtParagraphs = ocrParas
			rawLineCount = lineCnt
		}
	}

	if len(builtParagraphs) == 0 && inputText != "" {
		norm := strings.ReplaceAll(strings.ReplaceAll(req.Text, "\r\n", "\n"), "\r", "\n")
		for _, ln := range strings.Split(norm, "\n") {
			if strings.TrimSpace(ln) != "" {
				rawLineCount++
			}
		}
		// Pass req.Text (not TrimSpace'd inputText) so leading indentation on an opening fence line is preserved verbatim.
		rebuilt := RebuildParagraphs(req.Text, req.PreserveLines)
		builtParagraphs = make([]OCRParagraph, 0, len(rebuilt))
		for _, rp := range rebuilt {
			if rp.Merged != "" {
				builtParagraphs = append(builtParagraphs, OCRParagraph{
					Merged:   rp.Merged,
					Raw:      rp.Raw,
					Verbatim: rp.Verbatim,
				})
			}
		}
	}

	traceID := ""
	if validTraceparent(trace) {
		traceID = trace[3:35]
	}
	slog.Info(
		"translation.stage",
		"traceId", traceID,
		"phase", "paragraph.rebuild",
		"outcome", "success",
		"rawLines", rawLineCount,
		"rebuiltParagraphs", len(builtParagraphs),
		"preserveLines", req.PreserveLines,
		"durationMs", time.Since(started).Milliseconds(),
		"code.file.path", "internal/app/translate.go",
		"code.function.name", "translateDesktop",
	)

	if len(builtParagraphs) == 0 {
		writeJSON(w, 200, TranslateResponse{
			Segments:     []TranslateSegmentResult{},
			OCRText:      ocrText,
			OCRRawText:   ocrRawText,
			OCRMs:        ocrMs,
			ImageDataURL: imageDataURL,
		})
		return
	}
	// Verbatim fenced code blocks are never routed, billed, or cached, so exclude them from translation limits.
	translatableCount := 0
	totalRunes := 0
	for _, bp := range builtParagraphs {
		if bp.Verbatim {
			continue
		}
		translatableCount++
		segRunes := utf8.RuneCountInString(bp.Merged)
		if segRunes > maxTranslationSegmentChars {
			logStage("translate.end", "input_limit", -1)
			fail(w, 400, "translation_segment_too_long")
			return
		}
		totalRunes += segRunes
	}
	if translatableCount > maxTranslationSegments {
		logStage("translate.end", "input_limit", -1)
		fail(w, 400, "translation_too_many_segments")
		return
	}
	if totalRunes > maxTranslationTotalChars {
		logStage("translate.end", "input_limit", -1)
		fail(w, 400, "translation_total_too_long")
		return
	}

	// Validate ready_only strictly after input validation (item 9).
	if req.ReadyOnly {
		if strings.TrimSpace(req.Routing) == "cloud-only" {
			logStage("model.ready_only", "skipped", -1)
			fail(w, 409, "translation_model_not_ready")
			return
		}
		prepareLocal()
		if localErr != nil {
			logStage("model.ready_only", "skipped", -1)
			fail(w, 409, "translation_model_not_ready")
			return
		}
		logStage("model.ready_only", "hit", -1)
	}

	st := root.ensureTranslationStore()
	lookupOpts := store.LookupOptions{
		Scopes:         scopes,
		FallbackAny:    cfg.CacheFallbackAny,
		DictionaryOnly: req.ReadyOnly,
		MinCacheTier:   root.minCacheTierForRouting(routing),
	}
	results := make([]TranslateSegmentResult, len(builtParagraphs))

	var pending []desktopPendingItem

	nonVerbatim := make([]desktopNonVerbatimItem, 0, len(builtParagraphs))
	for i, item := range builtParagraphs {
		seg := item.Merged
		rawSrc := item.Raw
		if rawSrc == "" {
			rawSrc = seg
		}
		if r.Context().Err() != nil {
			logStage("translate.end", "cancelled", i)
			return
		}
		if item.Verbatim {
			root.recordStatVerbatim(r, seg)
			logStage("segment.end", "verbatim", i)
			results[i] = TranslateSegmentResult{
				Source:      seg,
				RawSource:   rawSrc,
				Box:         item.Box,
				Lines:       item.Lines,
				Translation: seg,
				Channel:     "verbatim",
				SourceKind:  "verbatim",
			}
			continue
		}
		meta := root.computeSegmentMeta(tgtLang, seg, nil, false)
		nonVerbatim = append(nonVerbatim, desktopNonVerbatimItem{
			idx:    i,
			seg:    seg,
			rawSrc: rawSrc,
			item:   item,
			meta:   meta,
		})
	}

	var lookupRes store.LookupResult
	var lookupOK bool
	if st != nil && len(nonVerbatim) > 0 {
		lookupItems := make([]store.LookupItem, len(nonVerbatim))
		itemScopes := make([][]string, len(nonVerbatim))
		hasCustomScopes := false
		for k, nv := range nonVerbatim {
			lookupItems[k] = store.LookupItem{
				Source:     nv.seg,
				SourceLang: srcLang,
				TargetLang: tgtLang,
				Domain:     "*",
			}
			if nv.meta.glossaryDigest != "" {
				itemScopes[k] = itemScopesWithGlossarySuffix(scopes, nv.meta.glossaryDigest)
				hasCustomScopes = true
			}
		}
		batchOpts := lookupOpts
		if hasCustomScopes {
			batchOpts.ItemScopes = itemScopes
		}
		if lk, lkErr := st.LookupBatch(r.Context(), lookupItems, batchOpts); lkErr == nil {
			lookupRes = lk
			lookupOK = true
		}
	}

	for k, nv := range nonVerbatim {
		logStage("dictionary.lookup", "started", nv.idx)
		if lookupOK && k < len(lookupRes.Translations) && lookupRes.Translations[k] != nil {
			src := ""
			if k < len(lookupRes.Sources) {
				src = lookupRes.Sources[k]
			}
			ch := "cache"
			switch {
			case src == "user":
				ch = "revision"
			case strings.HasPrefix(src, "pack:"):
				ch = "dictionary"
			}
			logStage("dictionary.lookup", ch, nv.idx)
			root.recordStatLookupHit(r, nv.seg, src)
			results[nv.idx] = TranslateSegmentResult{
				Source:      nv.seg,
				RawSource:   nv.rawSrc,
				Box:         nv.item.Box,
				Lines:       nv.item.Lines,
				Translation: *lookupRes.Translations[k],
				Channel:     ch,
			}
			continue
		}
		pending = append(pending, desktopPendingItem{
			idx:             nv.idx,
			seg:             nv.seg,
			rawSrc:          nv.rawSrc,
			item:            nv.item,
			matchedGlossary: nv.meta.glossaryMatches,
			segSuffix:       nv.meta.glossaryDigest,
			segStat:         root.newSegmentStat(r, nv.seg, 1),
		})
	}

	// Pre-translate multi-segment batches on the first currently available route when it is a batchable cloud LLM channel.
	brAll := root.ensureBreakers()
	batchRouteIdx := -1
	for rIdx, rt := range routes {
		if brAll.isRouteAvailableNow(rt.id) {
			batchRouteIdx = rIdx
			break
		}
	}
	root.preTranslateDesktopCloudBatch(r, req, trace, tgtLang, routes, batchRouteIdx, pending, imageDerived, canSendCloud, &confirmCloudSave, logStage)

	execOut := executeDesktopPending(r, st, brAll, routes, batchRouteIdx, pending, results, routing, srcLang, tgtLang, cloudConfigured, canSendCloud, translateLocal, translateCloudRoute, logStage)
	if execOut.cancelled {
		return
	}
	fallbackReason := execOut.fallbackReason
	modelUsed := execOut.modelUsed
	detectedSourceLang := execOut.detectedSourceLang
	firstFailChannel := execOut.firstFailChannel
	firstFailRouteID := execOut.firstFailRouteID
	firstFailErrObj := execOut.firstFailErrObj
	if execOut.cloudConfirmationRequired {
		cloudConfirmationRequired = true
	}

	anySuccess := false
	firstErr := ""
	if firstFailErrObj != nil {
		firstErr = firstFailErrObj.Error()
	}
	for _, rItem := range results {
		if rItem.Translation != "" {
			anySuccess = true
		} else if firstErr == "" && rItem.Error != "" {
			firstErr = rItem.Error
		}
	}
	if cloudConfirmationRequired {
		logStage("ocr.privacy_confirmation", "required", -1)
		logStage("translate.end", "cloud_confirmation_required", -1)
	} else if !anySuccess && firstErr != "" {
		if ocrText == "" {
			slog.Warn("translation.stage", "traceId", traceID, "phase", "translate.end", "outcome", "failed", "channel", firstFailChannel, "route_id", firstFailRouteID, "error", firstErr, "durationMs", time.Since(started).Milliseconds(), "code.file.path", "internal/app/translate.go", "code.function.name", "translateDesktop")
			if ra := routeRetryAfterSeconds(root, firstFailRouteID, firstFailErrObj); ra > 0 {
				w.Header().Set("Retry-After", strconv.Itoa(ra))
			}
			fail(w, 503, firstErr)
			return
		}
		logStage("translate.end", "ocr_only", -1)
	} else {
		logStage("translate.end", "success", -1)
	}

	writeJSON(w, 200, TranslateResponse{
		Segments:                  results,
		OCRText:                   ocrText,
		OCRRawText:                ocrRawText,
		OCRMs:                     ocrMs,
		ImageDataURL:              imageDataURL,
		FallbackReason:            fallbackReason,
		ModelUsed:                 modelUsed,
		DetectedSourceLang:        detectedSourceLang,
		CloudConfirmationRequired: cloudConfirmationRequired,
	})
}
