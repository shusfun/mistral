package app

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

func (a *App) translateStream(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	trace := r.Header.Get("traceparent")
	clientType := root.statsClientFromRequest(r).Type

	if root.isUpdating() {
		slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.stream", "outcome", "manager_updating", "clientType", clientType, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
		fail(w, 503, "manager_updating")
		return
	}
	var req StreamTranslateRequest
	if status, code := decodeCompat(w, r, 8<<20, &req); status != 0 {
		slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.stream", "outcome", code, "clientType", clientType, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
		fail(w, status, code)
		return
	}
	status, code, cfg, verbatimIdx, srcLang, tgtLang, routing := root.validateTranslateStreamRequest(&req)
	if status != 0 {
		slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.stream", "outcome", code, "clientType", clientType, "streamId", req.StreamID, "segments", len(req.Segments), "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
		fail(w, status, code)
		return
	}

	callerID := root.callerIdentity(r)
	if req.StreamID != "" {
		root.streamMu.Lock()
		if root.streamQueues == nil {
			root.streamQueues = map[string]*streamPlaces{}
		}
		if _, exists := root.streamQueues[req.StreamID]; exists {
			root.streamMu.Unlock()
			slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.stream", "outcome", "stream_id_conflict", "clientType", clientType, "streamId", req.StreamID, "segments", len(req.Segments), "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
			fail(w, 409, "stream_id_conflict")
			return
		}
		root.streamMu.Unlock()
	}

	w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(200)

	var writeMu sync.Mutex
	sendEvent := func(payload map[string]any) bool {
		writeMu.Lock()
		defer writeMu.Unlock()
		b, err := json.Marshal(payload)
		if err != nil {
			return false
		}
		b = append(b, '\n')
		if _, err := w.Write(b); err != nil {
			return false
		}
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		return true
	}

	_ = root.runTranslateStream(r.Context(), r, req, cfg, verbatimIdx, srcLang, tgtLang, routing, trace, callerID, sendEvent)
}

func (a *App) runTranslateStream(reqCtx context.Context, r *http.Request, req StreamTranslateRequest, cfg Config, verbatimIdx map[int]bool, srcLang, tgtLang, routing, trace, callerID string, sendEvent func(map[string]any) bool) string {
	root := a.root()
	started := time.Now()
	clientType := root.statsClientFromRequest(r).Type
	flightWG := getAppFlightWG(root)

	var firstEventRecorded atomic.Bool
	var firstEventMs atomic.Int64
	firstEventMs.Store(-1)
	rawSendEvent := sendEvent
	sendEvent = func(payload map[string]any) bool {
		if t, _ := payload["type"].(string); t == "segment" || t == "stage" || t == "error" {
			if firstEventRecorded.CompareAndSwap(false, true) {
				firstEventMs.Store(time.Since(started).Milliseconds())
			}
		}
		return rawSendEvent(payload)
	}

	slog.Info(
		"translation.stage",
		"traceId", traceRoot(trace),
		"phase", "translate.stream",
		"outcome", "started",
		"clientType", clientType,
		"segments", len(req.Segments),
		"streamId", req.StreamID,
		"code.file.path", "internal/app/translate_stream.go",
		"code.function.name", "translateStream",
	)

	var streamEntry *streamPlaces
	if req.StreamID != "" {
		root.streamMu.Lock()
		if root.streamQueues == nil {
			root.streamQueues = map[string]*streamPlaces{}
		}
		if _, exists := root.streamQueues[req.StreamID]; exists {
			root.streamMu.Unlock()
			slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.stream", "outcome", "stream_id_conflict", "clientType", clientType, "streamId", req.StreamID, "segments", len(req.Segments), "firstEventMs", firstEventMs.Load(), "durationMs", time.Since(started).Milliseconds(), "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
			return "stream_id_conflict"
		}
		streamEntry = &streamPlaces{owner: callerID}
		root.streamQueues[req.StreamID] = streamEntry
		root.streamMu.Unlock()
		defer func() {
			root.streamMu.Lock()
			if root.streamQueues[req.StreamID] == streamEntry {
				delete(root.streamQueues, req.StreamID)
			}
			root.streamMu.Unlock()
		}()
	}

	scopes, routes, target := root.resolveRoutePlan(routing, req.Model)
	hasLocalRoute := false
	hasCloudRoute := false
	firstCloudIdx := -1
	for i, rt := range routes {
		if rt.kind == "local" {
			hasLocalRoute = true
		} else {
			hasCloudRoute = true
			if firstCloudIdx < 0 {
				firstCloudIdx = i
			}
		}
	}
	localIsFirst := len(routes) > 0 && routes[0].kind == "local"
	st := root.ensureTranslationStore()

	streamCtx, preemptCh, cleanupStream := root.registerTabStreamOwned(reqCtx, callerID, req.TabID, strings.TrimSpace(req.SessionID))
	defer cleanupStream()

	// Emit verbatim fenced code blocks immediately before cache lookup, term checks, or local warmup (ADR 0013).
	pendingSegs := make([]StreamSegmentInput, 0, len(req.Segments))
	completedCount := 0

	nonVerbatimSegs := make([]StreamSegmentInput, 0, len(req.Segments))
	for _, seg := range req.Segments {
		if verbatimIdx[seg.Index] {
			root.recordStatVerbatim(r, seg.Source)
			completedCount++
			_ = sendEvent(map[string]any{
				"type":        "segment",
				"index":       seg.Index,
				"translation": seg.Source,
				"channel":     "verbatim",
				"source_kind": "verbatim",
			})
			continue
		}
		nonVerbatimSegs = append(nonVerbatimSegs, seg)
	}
	if len(nonVerbatimSegs) == 0 {
		_ = sendEvent(map[string]any{
			"type":      "done",
			"completed": completedCount,
			"failed":    0,
		})
		slog.Info("translation.stage", "traceId", traceRoot(trace), "phase", "translate.stream", "outcome", "success", "clientType", clientType, "streamId", req.StreamID, "completed", completedCount, "failed", 0, "firstEventMs", firstEventMs.Load(), "durationMs", time.Since(started).Milliseconds(), "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
		return ""
	}

	// Precompute per-segment glossary and keep_original metadata ONCE and carry it through the pipeline.
	baseMatcher := getStaticTermMatcher(root.customProtectedTerms())
	metaByIndex := make(map[int]segmentMeta, len(nonVerbatimSegs))
	for _, seg := range nonVerbatimSegs {
		metaByIndex[seg.Index] = root.computeSegmentMeta(tgtLang, seg.Source, baseMatcher, false)
	}

	// Fast check cache first in case another tab/stream just populated any segment
	if st != nil {
		lookupItems := make([]store.LookupItem, len(nonVerbatimSegs))
		itemScopes := make([][]string, len(nonVerbatimSegs))
		hasCustomScopes := false
		for i, seg := range nonVerbatimSegs {
			lookupItems[i] = store.LookupItem{
				Source:     seg.Source,
				SourceLang: srcLang,
				TargetLang: tgtLang,
				Domain:     req.Domain,
			}
			if suffix := metaByIndex[seg.Index].glossaryDigest; suffix != "" {
				itemScopes[i] = itemScopesWithGlossarySuffix(scopes, suffix)
				hasCustomScopes = true
			}
		}
		lookupOpts := store.LookupOptions{
			Scopes:       scopes,
			FallbackAny:  cfg.CacheFallbackAny,
			MinCacheTier: root.minCacheTierForRouting(routing),
		}
		if hasCustomScopes {
			lookupOpts.ItemScopes = itemScopes
		}
		if cached, err := st.LookupBatch(streamCtx, lookupItems, lookupOpts); err == nil {
			for i, seg := range nonVerbatimSegs {
				if cached.Translations[i] != nil {
					root.recordStatLookupHit(r, seg.Source, cached.Sources[i])
					completedCount++
					_ = sendEvent(map[string]any{
						"type":        "segment",
						"index":       seg.Index,
						"translation": *cached.Translations[i],
						"channel":     "cache",
						"source_kind": cached.Sources[i],
					})
				} else {
					pendingSegs = append(pendingSegs, seg)
				}
			}
		} else {
			pendingSegs = append(pendingSegs, nonVerbatimSegs...)
		}
	} else {
		pendingSegs = append(pendingSegs, nonVerbatimSegs...)
	}

	modelSegs := pendingSegs[:0]
	for _, seg := range pendingSegs {
		meta := metaByIndex[seg.Index]
		if keepsOriginalWithExtra(seg.Source, baseMatcher, meta.extraKeepTerms) {
			root.recordStatTerm(r, seg.Source)
			completedCount++
			_ = sendEvent(map[string]any{
				"type":        "segment",
				"index":       seg.Index,
				"translation": seg.Source,
				"channel":     "cache",
				"source_kind": "term",
			})
			continue
		}
		modelSegs = append(modelSegs, seg)
	}
	pendingSegs = modelSegs

	if len(pendingSegs) == 0 {
		_ = sendEvent(map[string]any{
			"type":      "done",
			"completed": completedCount,
			"failed":    0,
		})
		slog.Info("translation.stage", "traceId", traceRoot(trace), "phase", "translate.stream", "outcome", "success", "clientType", clientType, "streamId", req.StreamID, "completed", completedCount, "failed", 0, "firstEventMs", firstEventMs.Load(), "durationMs", time.Since(started).Milliseconds(), "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
		return ""
	}

	sr := &streamRunner{
		root:           root,
		r:              r,
		cfg:            cfg,
		srcLang:        srcLang,
		tgtLang:        tgtLang,
		trace:          trace,
		flightWG:       flightWG,
		streamCtx:      streamCtx,
		preemptCh:      preemptCh,
		routes:         routes,
		target:         target,
		st:             st,
		br:             root.ensureBreakers(),
		metaByIdx:      metaByIndex,
		inflight:       getAppInflight(root),
		sendEvent:      sendEvent,
		hasLocalRoute:  hasLocalRoute,
		hasCloudRoute:  hasCloudRoute,
		localIsFirst:   localIsFirst,
		firstCloudIdx:  firstCloudIdx,
		completedCount: completedCount,
	}

	// Coordinate local engine readiness & cold-start state.
	// When local is NOT the first available route, localReadyCh is created lazily
	// only if a segment actually fails preceding cloud routes and falls back to local.
	shouldWarmEager := hasLocalRoute && root.shouldWarmLocal(routing, target)
	if hasLocalRoute {
		if target != nil && target.isEngineReady() {
			sr.isLocalImmediatelyReady = true
			sr.ensureLocalStarted()
		} else if shouldWarmEager {
			sr.ensureLocalStarted()
		}
	}

	sr.localActiveEager = target != nil && (sr.isLocalImmediatelyReady || shouldWarmEager)
	if sr.localActiveEager {
		target.mu.Lock()
		target.state.Active++
		target.lastUse = time.Now()
		target.mu.Unlock()
		defer func() {
			target.mu.Lock()
			target.state.Active--
			target.lastUse = time.Now()
			target.mu.Unlock()
		}()
	}

	// Build route plan fingerprint for deduplication (item 7).
	var planBuilder strings.Builder
	for i, rt := range routes {
		if i > 0 {
			planBuilder.WriteByte(',')
		}
		planBuilder.WriteString(rt.id)
		planBuilder.WriteByte(':')
		planBuilder.WriteString(rt.model)
	}
	routePlanKey := planBuilder.String()

	// Group duplicate sources within this batch so each unique source translates once.
	groups := make([]*streamSegGroup, 0, len(pendingSegs))
	groupByKey := make(map[string]*streamSegGroup, len(pendingSegs))
	for _, seg := range pendingSegs {
		dk := seg.Source + "\x00" + srcLang + "\x00" + tgtLang + "\x00" + routePlanKey
		if g, ok := groupByKey[dk]; ok {
			g.members = append(g.members, seg)
			if seg.Priority < g.leader.Priority {
				g.leader.Priority = seg.Priority
			}
			continue
		}
		g := &streamSegGroup{
			leader:  seg,
			members: []StreamSegmentInput{seg},
			key:     dk,
		}
		groupByKey[dk] = g
		groups = append(groups, g)
	}

	// Track active route waiter per segment so /translate/priority works across all routes.
	routeWaiters := make([]*routeWaiter, len(groups))
	for i := range groups {
		routeWaiters[i] = &routeWaiter{}
	}
	registerStreamPlaces := func() {
		if streamEntry == nil {
			return
		}
		byIndex := make(map[int]*routeWaiter, len(pendingSegs))
		for i, g := range groups {
			for _, m := range g.members {
				byIndex[m.Index] = routeWaiters[i]
			}
		}
		streamEntry.mu.Lock()
		streamEntry.places = byIndex
		streamEntry.mu.Unlock()
	}

	// Initialize localSem and its limit BEFORE launching any goroutines (fixes item 1 data race).
	if target != nil && hasLocalRoute {
		sr.localSem = target.ensureLocalSemaphore()
		sr.localSem.setLimit(target.effectiveSequences())
	}

	// Line up for the local model by priority, then request order, before the workers start racing.
	places := make([]*priorityWaiter, len(groups))
	sr.coldViewportCloud = localIsFirst && cfg.ColdStartFastlane && !sr.isLocalImmediatelyReady && hasCloudRoute
	if target != nil && hasLocalRoute && localIsFirst {
		order := make([]int, len(groups))
		for i := range order {
			order[i] = i
		}
		sort.SliceStable(order, func(x, y int) bool {
			return groups[order[x]].leader.Priority < groups[order[y]].leader.Priority
		})
		for _, i := range order {
			if sr.coldViewportCloud && groups[i].leader.Priority == 0 {
				continue
			}
			places[i] = sr.localSem.reserve(groups[i].leader.Priority)
			routeWaiters[i].set(sr.localSem, places[i])
		}
	}

	var wg sync.WaitGroup
	batchRouteIdx := -1
	for rIdx, rt := range routes {
		if sr.br.isRouteAvailableNow(rt.id) {
			batchRouteIdx = rIdx
			break
		}
	}
	firstRouteBatchable := batchRouteIdx >= 0 && canBatchCloudRoute(routes[batchRouteIdx]) && !sr.coldViewportCloud
	if firstRouteBatchable {
		sr.dispatchBatchGroups(groups, places, routeWaiters, batchRouteIdx, registerStreamPlaces, &wg)
	} else {
		sr.dispatchNonBatchGroups(groups, places, routeWaiters, registerStreamPlaces, &wg)
	}

	wg.Wait()
	if streamCtx.Err() != nil {
		select {
		case <-preemptCh:
			sr.cancelledByPreempt.Store(true)
		default:
		}
		if sr.cancelledByPreempt.Load() {
			_ = sendEvent(map[string]any{
				"type":   "cancelled",
				"reason": "superseded",
			})
		}
		slog.Info("translation.stage", "traceId", traceRoot(trace), "phase", "translate.stream", "outcome", "cancelled", "clientType", clientType, "streamId", req.StreamID, "firstEventMs", firstEventMs.Load(), "durationMs", time.Since(started).Milliseconds(), "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
		return ""
	}

	slog.Info(
		"translation.stage",
		"traceId", traceRoot(trace),
		"phase", "translate.stream",
		"outcome", "success",
		"clientType", clientType,
		"streamId", req.StreamID,
		"completed", sr.completedCount,
		"failed", sr.failedCount,
		"firstEventMs", firstEventMs.Load(),
		"durationMs", time.Since(started).Milliseconds(),
		"code.file.path", "internal/app/translate_stream.go",
		"code.function.name", "translateStream",
	)
	doneEv := map[string]any{
		"type":      "done",
		"completed": sr.completedCount,
		"failed":    sr.failedCount,
	}
	if sr.detectedSourceLang != "" {
		doneEv["detected_source_lang"] = sr.detectedSourceLang
	}
	_ = sendEvent(doneEv)
	return ""
}
