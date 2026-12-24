package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

var localRetryDelay = time.Second

type StreamSegmentInput struct {
	Index    int    `json:"index"`
	Source   string `json:"source"`
	Priority int    `json:"priority"`
}

type StreamTranslateRequest struct {
	Segments   []StreamSegmentInput `json:"segments"`
	SourceLang string               `json:"source_lang"`
	TargetLang string               `json:"target_lang"`
	Domain     string               `json:"domain"`
	Routing    string               `json:"routing,omitempty"`
	Model      string               `json:"model,omitempty"`
	TabID      int                  `json:"tab_id,omitempty"`
	SessionID  string               `json:"session_id,omitempty"`
	StreamID   string               `json:"stream_id,omitempty"`
}

type tabSessionEntry struct {
	sessionID string
	cancels   map[string]context.CancelFunc
}

func (a *App) registerTabStream(ctx context.Context, tabID int, sessionID string) (context.Context, func()) {
	streamCtx, cancel := context.WithCancel(ctx)
	if tabID <= 0 || sessionID == "" {
		return streamCtx, cancel
	}
	streamKey := randomToken()[:12]
	a.tabMu.Lock()
	if a.tabSessions == nil {
		a.tabSessions = make(map[int]*tabSessionEntry)
	}
	prev := a.tabSessions[tabID]
	if prev != nil && prev.sessionID != sessionID {
		for _, c := range prev.cancels {
			c()
		}
		prev = nil
	}
	if prev == nil {
		prev = &tabSessionEntry{
			sessionID: sessionID,
			cancels:   make(map[string]context.CancelFunc),
		}
		a.tabSessions[tabID] = prev
	}
	prev.cancels[streamKey] = cancel
	a.tabMu.Unlock()

	cleanup := func() {
		cancel()
		a.tabMu.Lock()
		if cur := a.tabSessions[tabID]; cur != nil && cur.sessionID == sessionID {
			delete(cur.cancels, streamKey)
			if len(cur.cancels) == 0 {
				delete(a.tabSessions, tabID)
			}
		}
		a.tabMu.Unlock()
	}
	return streamCtx, cleanup
}

func (a *App) translateStream(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	if root.isUpdating() {
		fail(w, 503, "manager_updating")
		return
	}
	trace := r.Header.Get("traceparent")
	started := time.Now()

	var req StreamTranslateRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20))
	if err := dec.Decode(&req); err != nil {
		fail(w, 400, "invalid_json")
		return
	}
	if len(req.Segments) == 0 || len(req.Segments) > 256 {
		fail(w, 400, "translation_input_limit")
		return
	}
	for i := range req.Segments {
		if strings.TrimSpace(req.Segments[i].Source) == "" || len(req.Segments[i].Source) > 24000 {
			fail(w, 400, "translation_input_limit")
			return
		}
		req.Segments[i].Priority = clampPriority(req.Segments[i].Priority)
	}
	if req.StreamID != "" && !validStreamID(req.StreamID) {
		fail(w, 400, "translation_input_limit")
		return
	}

	root.mu.Lock()
	cfg := root.config
	root.mu.Unlock()

	routing := strings.TrimSpace(req.Routing)
	if routing == "" {
		routing = cfg.TranslateRouting
	}
	if routing == "" {
		routing = "local-first"
	}
	if routing != "local-first" && routing != "local-only" && routing != "cloud-only" {
		fail(w, 400, "invalid_routing")
		return
	}

	srcLang := NormalizeRuleLang(req.SourceLang)
	tgtLang := NormalizeRuleLang(req.TargetLang)
	if tgtLang == "auto" || tgtLang == "*" {
		if cfg.DefaultTargetLang != "" {
			tgtLang = NormalizeRuleLang(cfg.DefaultTargetLang)
		} else {
			tgtLang = "zh-CN"
		}
	}

	prefScope, fallScope, localScope, cloudScope, target := root.resolveScopes(routing, req.Model)
	cloudReady := isCloudConfigured(cfg)
	st := root.ensureTranslationStore()

	streamCtx, cleanupStream := root.registerTabStream(r.Context(), req.TabID, strings.TrimSpace(req.SessionID))
	defer cleanupStream()

	w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(200)

	emitter := &ndjsonEmitter{w: w}
	pendingSegs, completedCount := a.emitCachedStreamSegments(streamCtx, st, req.Segments, srcLang, tgtLang, req.Domain, prefScope, fallScope, emitter)
	failedCount := 0
	var countMu sync.Mutex

	if len(pendingSegs) == 0 {
		_ = emitter.send(map[string]any{"type": "done", "completed": completedCount, "failed": 0})
		return
	}

	localReadyCh, isLocalImmediatelyReady, getLocalErr := startStreamLocalWarmup(streamCtx, target, routing, trace, cloudReady, emitter)

	if target != nil && routing != "cloud-only" {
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

	cloudSem := make(chan struct{}, 4)
	runCloud := func(seg StreamSegmentInput) (string, error) {
		select {
		case cloudSem <- struct{}{}:
		case <-streamCtx.Done():
			return "", errors.New("cancelled")
		}
		defer func() { <-cloudSem }()
		return root.translateViaCloud(streamCtx, cfg, seg.Source, tgtLang, trace)
	}

	// Line up for the local model by priority, then request order, before the workers start racing.
	// Viewport segments headed to cloud during a cold start line up only if cloud fails.
	var localSem *prioritySemaphore
	var localLimit int
	places := make([]*priorityWaiter, len(pendingSegs))
	if target != nil && routing != "cloud-only" {
		localSem = target.ensureLocalSemaphore()
		localLimit = target.effectiveSequences()
		order := make([]int, len(pendingSegs))
		for i := range order {
			order[i] = i
		}
		sort.SliceStable(order, func(x, y int) bool {
			return pendingSegs[order[x]].Priority < pendingSegs[order[y]].Priority
		})
		coldViewportCloud := routing == "local-first" && !isLocalImmediatelyReady && cloudReady
		for _, i := range order {
			if coldViewportCloud && pendingSegs[i].Priority == 0 {
				continue
			}
			places[i] = localSem.reserve(localLimit, pendingSegs[i].Priority)
		}
		if req.StreamID != "" {
			byIndex := make(map[int]*priorityWaiter, len(places))
			for i, place := range places {
				if place != nil {
					byIndex[pendingSegs[i].Index] = place
				}
			}
			root.streamMu.Lock()
			if root.streamQueues == nil {
				root.streamQueues = map[string]*streamPlaces{}
			}
			root.streamQueues[req.StreamID] = &streamPlaces{sem: localSem, places: byIndex}
			root.streamMu.Unlock()
			defer func() {
				root.streamMu.Lock()
				delete(root.streamQueues, req.StreamID)
				root.streamMu.Unlock()
			}()
		}
	}

	runLocal := func(seg StreamSegmentInput, place **priorityWaiter) (string, error) {
		select {
		case <-localReadyCh:
		case <-streamCtx.Done():
			return "", errors.New("cancelled")
		}
		if err := getLocalErr(); err != nil {
			return "", err
		}
		w := *place
		*place = nil
		if w == nil {
			w = localSem.reserve(localLimit, seg.Priority)
		}
		if err := localSem.wait(streamCtx, w, localLimit); err != nil {
			return "", errors.New("cancelled")
		}
		defer localSem.release(localLimit)

		target.mu.Lock()
		proc := target.engine
		modelName := target.config.Model
		running := proc != nil && target.state.State == "running"
		if running {
			target.state.Requests++
			target.lastUse = time.Now()
		}
		target.mu.Unlock()
		if !running {
			return "", errors.New("engine_exited")
		}
		out, err := root.translateChatWithSplit(streamCtx, "local", proc.target+"/v1/chat/completions", "", proc.modelID, modelName, seg.Source, tgtLang, trace)
		if err != nil && err.Error() == "engine_inference_failed" {
			// The runtime restarts its engine after an internal fault and fails everything in flight; one retry rides that out.
			select {
			case <-time.After(localRetryDelay):
			case <-streamCtx.Done():
				return "", errors.New("cancelled")
			}
			slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.segment", "outcome", "retry", "index", seg.Index, "channel", "local", "error", "engine_inference_failed", "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
			out, err = root.translateChatWithSplit(streamCtx, "local", proc.target+"/v1/chat/completions", "", proc.modelID, modelName, seg.Source, tgtLang, trace)
		}
		return out, err
	}

	var wg sync.WaitGroup
	for i, seg := range pendingSegs {
		seg := seg
		place := places[i]
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() {
				if place != nil {
					localSem.cancel(place, localLimit)
				}
			}()
			if streamCtx.Err() != nil {
				return
			}

			var tr, channel, fallbackReason string
			var err error

			switch routing {
			case "cloud-only":
				channel = "cloud"
				tr, err = runCloud(seg)
			case "local-only":
				channel = "local"
				tr, err = runLocal(seg, &place)
			default: // local-first
				localCurrentlyReady := isLocalImmediatelyReady
				if !localCurrentlyReady {
					select {
					case <-localReadyCh:
						localCurrentlyReady = getLocalErr() == nil
					default:
					}
				}
				// Cold-start viewport fast path (ADR 0006): while local model is loading, viewport segments (priority 0) go to cloud immediately!
				if !localCurrentlyReady && seg.Priority == 0 && cloudReady {
					tr, err = runCloud(seg)
					if err == nil {
						channel = "cloud"
						fallbackReason = "cold_start_viewport"
						break
					}
					// If cloud quota/error happened during cold start, still let local try once ready!
				}
				tr, err = runLocal(seg, &place)
				if err == nil {
					channel = "local"
					break
				}
				localFailCode := err.Error()
				if cloudReady && streamCtx.Err() == nil {
					cTr, cErr := runCloud(seg)
					if cErr == nil {
						tr = cTr
						channel = "cloud"
						fallbackReason = localFailCode
						err = nil
					} else {
						err = cErr
					}
				}
			}

			if streamCtx.Err() != nil {
				return
			}

			if err == nil && tr != "" {
				if st != nil {
					scope := localScope
					if channel == "cloud" {
						scope = cloudScope
					}
					_ = st.EnqueueModelCache([]store.ModelCacheEntry{{
						Source:      seg.Source,
						Translation: tr,
						SourceLang:  srcLang,
						TargetLang:  tgtLang,
						Channel:     channel,
						Scope:       scope,
					}})
				}
				countMu.Lock()
				completedCount++
				countMu.Unlock()
				ev := map[string]any{
					"type":        "segment",
					"index":       seg.Index,
					"translation": tr,
					"channel":     channel,
				}
				if fallbackReason != "" {
					ev["fallback_reason"] = fallbackReason
				}
				_ = emitter.send(ev)
			} else {
				errCode := "translation_failed"
				if err != nil {
					errCode = err.Error()
				}
				countMu.Lock()
				failedCount++
				countMu.Unlock()
				slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.segment", "outcome", "failed", "index", seg.Index, "channel", channel, "error", errCode, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
				_ = emitter.send(map[string]any{
					"type":  "segment",
					"index": seg.Index,
					"error": errCode,
				})
			}
		}()
	}

	wg.Wait()
	if streamCtx.Err() != nil {
		slog.Info("translation.stage", "traceId", traceRoot(trace), "phase", "translate.stream", "outcome", "cancelled", "durationMs", time.Since(started).Milliseconds(), "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
		return
	}

	slog.Info(
		"translation.stage",
		"traceId", traceRoot(trace),
		"phase", "translate.stream",
		"outcome", "success",
		"completed", completedCount,
		"failed", failedCount,
		"durationMs", time.Since(started).Milliseconds(),
		"code.file.path", "internal/app/translate_stream.go",
		"code.function.name", "translateStream",
	)
	_ = emitter.send(map[string]any{
		"type":      "done",
		"completed": completedCount,
		"failed":    failedCount,
	})
}
