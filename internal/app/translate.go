package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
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
)

func isLocalRouteEnabled(cfg Config) bool {
	for _, id := range cfg.RouteOrder {
		if strings.TrimSpace(id) == "local" {
			return true
		}
	}
	return false
}

func routeRetryAfterSeconds(root *App, routeID string, err error) int {
	if d := routeErrorRetryAfter(err); d > 0 {
		return int(math.Ceil(d.Seconds()))
	}
	if routeID != "" {
		br := root.ensureBreakers()
		h := br.snapshot(routeID, true)
		if h.State == "cooldown" && h.Until != nil {
			if rem := h.Until.Sub(br.nowTime()); rem > 0 {
				return int(math.Ceil(rem.Seconds()))
			}
		}
	}
	return 0
}

type TranslateSegmentResult struct {
	Source      string        `json:"source"`
	RawSource   string        `json:"raw_source,omitempty"`
	Box         *[4]float64   `json:"box,omitempty"`
	Lines       []OCRLineGeom `json:"lines,omitempty"`
	Translation string        `json:"translation,omitempty"`
	Channel     string        `json:"channel,omitempty"`
	SourceKind  string        `json:"source_kind,omitempty"`
	Error       string        `json:"error,omitempty"`
}

type TranslateRequest struct {
	Text              string `json:"text"`
	ImageBase64       string `json:"image_base64"`
	SourceLang        string `json:"source_lang"`
	TargetLang        string `json:"target_lang"`
	Routing           string `json:"routing"`
	Model             string `json:"model"`
	PreserveLines     bool   `json:"preserve_lines"`
	ConfirmCloudImage bool   `json:"confirm_cloud_image"`
	ReadyOnly         bool   `json:"ready_only"`
	OCRDerived        bool   `json:"ocr_derived"`
}

type TranslateResponse struct {
	Segments                  []TranslateSegmentResult `json:"segments"`
	OCRText                   string                   `json:"ocr_text,omitempty"`
	OCRRawText                string                   `json:"ocr_raw_text,omitempty"`
	OCRMs                     int64                    `json:"ocr_ms,omitempty"`
	FallbackReason            string                   `json:"fallback_reason,omitempty"`
	ModelUsed                 string                   `json:"model_used,omitempty"`
	DetectedSourceLang        string                   `json:"detected_source_lang,omitempty"`
	CloudConfirmationRequired bool                     `json:"cloud_confirmation_required,omitempty"`
}

func extractChatCompletionText(body []byte) (string, error) {
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
			Text string `json:"text"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", errors.New("invalid_response")
	}
	if len(parsed.Choices) == 0 {
		return "", errors.New("empty_response")
	}
	txt := strings.TrimSpace(parsed.Choices[0].Message.Content)
	if txt == "" {
		txt = strings.TrimSpace(parsed.Choices[0].Text)
	}
	if txt == "" {
		return "", errors.New("empty_response")
	}
	// Strip optional markdown code fences if a general chat model wrapped single output
	if strings.HasPrefix(txt, "```") && strings.HasSuffix(txt, "```") {
		lines := strings.Split(txt, "\n")
		if len(lines) >= 3 {
			txt = strings.TrimSpace(strings.Join(lines[1:len(lines)-1], "\n"))
		}
	}
	return txt, nil
}

func (a *App) callChatModelSingle(ctx context.Context, endpoint, bearer, modelID, promptModel, source, targetLang, trace string) (string, error) {
	doAttempt := func(strict bool) (string, error) {
		prompt, err := BuildTranslationPromptWithOptions(promptModel, []string{source}, targetLang, PromptOptions{StrictRetry: strict})
		if err != nil {
			return "", err
		}
		messages := make([]map[string]string, 0, 2)
		if strings.TrimSpace(prompt.System) != "" {
			messages = append(messages, map[string]string{"role": "system", "content": prompt.System})
		}
		messages = append(messages, map[string]string{"role": "user", "content": prompt.User})
		reqPayload := map[string]any{
			"model":       modelID,
			"messages":    messages,
			"temperature": 0.1,
			"stream":      false,
		}
		encoded, err := json.Marshal(reqPayload)
		if err != nil {
			return "", err
		}
		req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(encoded))
		if err != nil {
			return "", err
		}
		req.Header.Set("Content-Type", "application/json")
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if trace != "" {
			req.Header.Set("traceparent", trace)
		}
		client := newUpstreamHTTPClient(90 * time.Second)
		resp, err := client.Do(req)
		if err != nil {
			if bearer == "" && !isTimeoutError(err) {
				return "", errors.New("engine_connection_failed")
			}
			return "", classifyUpstreamTransportError(ctx, err)
		}
		defer resp.Body.Close()
		respBytes, err := readUpstreamBody(resp.Body)
		if err != nil {
			return "", err
		}
		if resp.StatusCode != 200 {
			if bearer == "" && resp.StatusCode >= http.StatusInternalServerError {
				return "", errors.New("engine_inference_failed")
			}
			if resp.StatusCode == 401 || resp.StatusCode == 403 {
				return "", errors.New("cloud_key_required")
			}
			return "", errors.New("operation_failed")
		}
		translated, err := extractChatCompletionText(respBytes)
		if err != nil {
			return "", err
		}
		if looksLikeNonTranslationWithTerms(source, translated, targetLang, a.customProtectedTerms()) {
			if bearer == "" {
				return "", errLocalNonTranslation
			}
			return "", errors.New(errCodeCloudNonTranslation)
		}
		if !validTranslatedSegmentPlaceholders(source, translated) {
			return "", errors.New("invalid_response")
		}
		return translated, nil
	}
	translated, err := doAttempt(false)
	if err != nil && !SingleTextModel(promptModel) && ctx.Err() == nil && (err.Error() == errCodeCloudNonTranslation || errors.Is(err, errLocalNonTranslation)) {
		translated, err = doAttempt(true)
	}
	return translated, err
}

func (a *App) reserveTranslationEngine(readyOnly bool) (*engineProcess, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if isProcessReady(a.engine) && a.state.State == "running" {
		a.state.Active++
		a.lastUse = time.Now()
		return a.engine, nil
	}
	if readyOnly {
		return nil, errors.New("translation_model_not_ready")
	}
	if a.engine == nil && !a.config.AutoStart {
		return nil, errors.New("runtime_stopped")
	}
	a.state.Active++
	a.lastUse = time.Now()
	return nil, nil
}

func (a *App) releaseTranslationEngine() {
	a.mu.Lock()
	a.state.Active--
	a.lastUse = time.Now()
	a.mu.Unlock()
}

func (a *App) translateLocalSegment(ctx context.Context, process *engineProcess, source, targetLang, trace string) (string, string, error) {
	a.mu.Lock()
	if a.engine != process || a.state.State != "running" {
		a.mu.Unlock()
		return "", "", errors.New("engine_exited")
	}
	modelName := a.config.Model
	a.state.Requests++
	a.mu.Unlock()
	translation, err := a.root().translateChatWithSplit(ctx, "local", process.target+"/v1/chat/completions", "", process.modelID, modelName, source, targetLang, trace)
	return translation, modelName, err
}

func (a *App) translateCloudSegment(ctx context.Context, cloudURL, cloudKey, cloudModel, source, targetLang, trace string) (string, error) {
	if strings.TrimSpace(cloudURL) == "" || strings.TrimSpace(cloudModel) == "" {
		return "", errors.New("cloud_not_configured")
	}
	if strings.TrimSpace(cloudKey) == "" {
		return "", errors.New("cloud_key_required")
	}
	modelID := strings.TrimSpace(cloudModel)
	return a.callChatModelSingle(ctx, strings.TrimSpace(cloudURL), strings.TrimSpace(cloudKey), modelID, modelID, source, targetLang, trace)
}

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
	imageInput := strings.TrimSpace(req.ImageBase64) != ""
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
	var builtParagraphs []OCRParagraph
	rawLineCount := 0

	if imageInput {
		rawB64 := strings.TrimSpace(req.ImageBase64)
		if idx := strings.Index(rawB64, ","); idx >= 0 && strings.HasPrefix(rawB64, "data:") {
			rawB64 = rawB64[idx+1:]
		}
		imgBytes, err := base64.StdEncoding.DecodeString(rawB64)
		if err != nil || len(imgBytes) == 0 {
			fail(w, 400, "invalid_json")
			return
		}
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
			Segments:   []TranslateSegmentResult{},
			OCRText:    ocrText,
			OCRRawText: ocrRawText,
			OCRMs:      ocrMs,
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
	var fallbackReason string
	var modelUsed string
	var detectedSourceLang string
	var firstFailChannel, firstFailRouteID string
	var firstFailErrObj error

	type pendingItem struct {
		idx             int
		seg             string
		rawSrc          string
		item            OCRParagraph
		matchedGlossary []store.GlossaryEntry
		segSuffix       string
		segStat         *segmentStatTracker
		prefilledTr     string
		prefilledOK     bool
		prefilledErr    error
	}
	var pending []pendingItem

	type nonVerbatimItem struct {
		idx     int
		seg     string
		rawSrc  string
		item    OCRParagraph
		meta    segmentMeta
		segStat *segmentStatTracker
	}
	nonVerbatim := make([]nonVerbatimItem, 0, len(builtParagraphs))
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
		nonVerbatim = append(nonVerbatim, nonVerbatimItem{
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
		pending = append(pending, pendingItem{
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
	if batchRouteIdx >= 0 && canBatchCloudRoute(routes[batchRouteIdx]) && canSendCloud() && len(pending) > 1 {
		rt := routes[batchRouteIdx]
		// Deduplicate identical source+glossary pairs so sync multi-segment batching translates each unique line once.
		type syncGroup struct {
			leaderPendingIdx int
			memberIdxs       []int
		}
		groups := make([]syncGroup, 0, len(pending))
		groupByKey := make(map[string]int, len(pending))
		for k, p := range pending {
			gKey := p.seg + "\x00" + p.segSuffix
			if gi, exists := groupByKey[gKey]; exists {
				groups[gi].memberIdxs = append(groups[gi].memberIdxs, k)
			} else {
				groupByKey[gKey] = len(groups)
				groups = append(groups, syncGroup{leaderPendingIdx: k, memberIdxs: []int{k}})
			}
		}
		planItems := make([]batchPlanItem, len(groups))
		for gi, g := range groups {
			planItems[gi] = batchPlanItem{Priority: 0, Runes: utf8.RuneCountInString(pending[g.leaderPendingIdx].seg)}
		}
		for _, pb := range planCloudBatches(planItems) {
			if len(pb) < 2 {
				continue
			}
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
			ok, isProbe := br.allowOrWaitProbe(r.Context(), rt.id)
			if !ok {
				for _, gi := range pb {
					for _, k := range groups[gi].memberIdxs {
						pending[k].prefilledErr = errors.New("route_unavailable")
					}
				}
				continue
			}
			chLim := root.ensureChannelLimiter(rt.id)
			waiter := chLim.sem.reserve(0)
			if err := chLim.sem.wait(r.Context(), waiter); err != nil {
				if isProbe {
					br.releaseProbe(rt.id)
				}
				for _, gi := range pb {
					for _, k := range groups[gi].memberIdxs {
						pending[k].prefilledErr = errors.New("cancelled")
					}
				}
				continue
			}
			sources := make([]string, len(pb))
			glossaryLists := make([][]store.GlossaryEntry, len(pb))
			for j, gi := range pb {
				pk := groups[gi].leaderPendingIdx
				sources[j] = pending[pk].seg
				glossaryLists[j] = pending[pk].matchedGlossary
			}
			batchStarted := time.Now()
			bRes := root.translateCloudBatchOpts(r.Context(), rt.channel, "", sources, tgtLang, trace, glossaryLists, true, true)
			batchElapsed := time.Since(batchStarted)
			pending[groups[pb[0]].leaderPendingIdx].segStat.req(rt.id, rt.model, bRes.calls)
			if bRes.err != nil {
				if isPermanentRouteError(bRes.err) {
					br.recordPermanentDetail(rt.id, bRes.err.Error(), routeErrorDetail(bRes.err, rt.channel.APIKey))
				} else if isTransientRouteError(bRes.err) {
					br.recordTransientDetail(rt.id, bRes.err.Error(), routeErrorDetail(bRes.err, rt.channel.APIKey), routeErrorRetryAfter(bRes.err))
					if isAdaptiveBackoffError(bRes.err) && chLim.recordBackoff(br.cooldownUntil(rt.id)) {
						root.notifyEventSubscribers()
					}
				} else if isProbe {
					br.releaseProbe(rt.id)
				}
				chLim.sem.release()
				for _, gi := range pb {
					for _, k := range groups[gi].memberIdxs {
						pending[k].segStat.fail(rt.id, rt.model, bRes.err)
						pending[k].prefilledErr = bRes.err
					}
				}
				continue
			}
			if bRes.parsed.wholeFailed {
				if isProbe {
					br.releaseProbe(rt.id)
				}
				chLim.sem.release()
				continue
			}
			validCount := 0
			for j, gi := range pb {
				if bRes.parsed.valid[j] {
					validCount++
					for _, k := range groups[gi].memberIdxs {
						pending[k].prefilledTr = bRes.parsed.translations[j]
						pending[k].prefilledOK = true
					}
				}
			}
			br.recordSuccessLatency(rt.id, batchElapsed)
			if chLim.recordSuccessWeight(validCount) {
				root.notifyEventSubscribers()
			}
			chLim.sem.release()
		}
	}

	for _, p := range pending {
		i := p.idx
		seg := p.seg
		rawSrc := p.rawSrc
		item := p.item
		matchedGlossary := p.matchedGlossary
		segSuffix := p.segSuffix
		segStat := p.segStat
		if r.Context().Err() != nil {
			logStage("translate.end", "cancelled", i)
			return
		}
		logStage("model.request", routing, i)

		var firstFail string
		var bestErr error
		var bestCh, bestRouteID, bestModel string
		var gotTr, gotCh, gotModel, gotScope, gotDetectedLang string
		needCloudConfirm := false
		recordCandidate := func(ch, routeID, model string, err error) {
			if err == nil {
				return
			}
			if routeErrorPriority(err) > routeErrorPriority(bestErr) {
				bestErr = err
				bestCh = ch
				bestRouteID = routeID
				bestModel = model
			}
		}
		for rIdx, rt := range routes {
			if rIdx == batchRouteIdx && p.prefilledOK {
				segStat.ok(rt.id, rt.model)
				if rt.kind != "deepl" && len(matchedGlossary) > 0 {
					if missed := countGlossaryMisses(p.prefilledTr, matchedGlossary); missed > 0 {
						segStat.termMissed(rt.id, rt.model, missed)
					}
				}
				gotTr = p.prefilledTr
				gotCh = "cloud"
				gotModel = rt.model
				gotScope = rt.scope
				if rt.kind != "deepl" && segSuffix != "" {
					gotScope = rt.scope + segSuffix
				}
				break
			}
			if rIdx == batchRouteIdx && p.prefilledErr != nil {
				firstFail = p.prefilledErr.Error()
				recordCandidate("cloud", rt.id, rt.model, p.prefilledErr)
				continue
			}
			if rt.kind == "local" {
				segStat.req("local", rt.model, 1)
				localStarted := time.Now()
				tr, mUsed, err := translateLocal(seg, i)
				localElapsed := time.Since(localStarted)
				if err == nil {
					brAll.recordSuccessLatency("local", localElapsed)
					segStat.ok("local", mUsed)
					gotTr = tr
					gotCh = "local"
					gotModel = mUsed
					gotScope = rt.scope
					break
				}
				segStat.fail("local", "", err)
				logStage("model.local_failed", err.Error(), i)
				if firstFail == "" && rIdx == 0 {
					firstFail = err.Error()
				}
				recordCandidate("local", "local", rt.model, err)
				continue
			}
			if !canSendCloud() {
				needCloudConfirm = true
				recordCandidate("cloud", rt.id, rt.model, errors.New("cloud_image_confirmation_required"))
				continue
			}
			cTr, cDetected, err := translateCloudRoute(rt, seg, tgtLang, matchedGlossary, segStat)
			if err == nil {
				segStat.ok(rt.id, rt.model)
				if rt.kind != "deepl" && len(matchedGlossary) > 0 {
					if missed := countGlossaryMisses(cTr, matchedGlossary); missed > 0 {
						segStat.termMissed(rt.id, rt.model, missed)
					}
				}
				gotTr = cTr
				gotCh = "cloud"
				gotModel = rt.model
				gotScope = rt.scope
				if rt.kind != "deepl" && segSuffix != "" {
					gotScope = rt.scope + segSuffix
				}
				gotDetectedLang = cDetected
				break
			}
			segStat.fail(rt.id, rt.model, err)
			if firstFail == "" && rIdx == 0 {
				firstFail = err.Error()
			}
			recordCandidate("cloud", rt.id, rt.model, err)
		}

		if gotTr != "" {
			modelUsed = gotModel
			if detectedSourceLang == "" && gotDetectedLang != "" {
				detectedSourceLang = gotDetectedLang
			}
			if firstFail != "" && fallbackReason == "" {
				fallbackReason = firstFail
			}
			results[i] = TranslateSegmentResult{Source: seg, RawSource: rawSrc, Box: item.Box, Lines: item.Lines, Translation: gotTr, Channel: gotCh}
			if st != nil && gotScope != "" {
				_ = st.EnqueueModelCache([]store.ModelCacheEntry{{Source: seg, Translation: gotTr, SourceLang: srcLang, TargetLang: tgtLang, Channel: gotCh, Scope: gotScope}})
			}
		} else {
			if needCloudConfirm && cloudConfigured {
				cloudConfirmationRequired = true
			}
			errCode := "no_available_route"
			if bestErr != nil {
				errCode = bestErr.Error()
			}
			if !(needCloudConfirm && cloudConfigured) {
				segStat.giveUp(bestRouteID, bestModel, errors.New(errCode))
			}
			if firstFailErrObj == nil || routeErrorPriority(bestErr) > routeErrorPriority(firstFailErrObj) {
				firstFailChannel = bestCh
				firstFailRouteID = bestRouteID
				firstFailErrObj = bestErr
			}
			results[i] = TranslateSegmentResult{Source: seg, RawSource: rawSrc, Box: item.Box, Lines: item.Lines, Error: errCode}
		}
		outcome := results[i].Channel
		if results[i].Error != "" {
			outcome = results[i].Error
		}
		logStage("segment.end", outcome, i)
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
		FallbackReason:            fallbackReason,
		ModelUsed:                 modelUsed,
		DetectedSourceLang:        detectedSourceLang,
		CloudConfirmationRequired: cloudConfirmationRequired,
	})
}
