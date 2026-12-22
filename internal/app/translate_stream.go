package app

import (
	"container/heap"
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

type priorityWaiter struct {
	priority int
	seq      int64
	ready    chan struct{}
	index    int
}

type priorityQueue []*priorityWaiter

func (pq priorityQueue) Len() int { return len(pq) }
func (pq priorityQueue) Less(i, j int) bool {
	if pq[i].priority != pq[j].priority {
		return pq[i].priority < pq[j].priority
	}
	return pq[i].seq < pq[j].seq
}
func (pq priorityQueue) Swap(i, j int) {
	pq[i], pq[j] = pq[j], pq[i]
	pq[i].index = i
	pq[j].index = j
}
func (pq *priorityQueue) Push(x any) {
	item := x.(*priorityWaiter)
	item.index = len(*pq)
	*pq = append(*pq, item)
}
func (pq *priorityQueue) Pop() any {
	old := *pq
	n := len(old)
	item := old[n-1]
	old[n-1] = nil
	item.index = -1
	*pq = old[:n-1]
	return item
}

type prioritySemaphore struct {
	mu      sync.Mutex
	active  int
	seq     int64
	waiters priorityQueue
}

func newPrioritySemaphore() *prioritySemaphore {
	return &prioritySemaphore{}
}

// reserve takes a place in line immediately, so places reserved in order are served in that order within a priority.
func (s *prioritySemaphore) reserve(limit, priority int) *priorityWaiter {
	if limit < 1 {
		limit = 1
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.seq++
	w := &priorityWaiter{
		priority: priority,
		seq:      s.seq,
		ready:    make(chan struct{}),
		index:    -1,
	}
	if s.active < limit && len(s.waiters) == 0 {
		s.active++
		close(w.ready)
		return w
	}
	heap.Push(&s.waiters, w)
	return w
}

// cancel gives back a reserved place that will not be used.
func (s *prioritySemaphore) cancel(w *priorityWaiter, limit int) {
	s.mu.Lock()
	if w.index >= 0 {
		heap.Remove(&s.waiters, w.index)
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	s.release(limit)
}

// reprioritize moves a place that is still waiting to a new priority, e.g. after the reader scrolls it into view.
func (s *prioritySemaphore) reprioritize(w *priorityWaiter, priority int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if w.index < 0 || w.priority == priority {
		return false
	}
	w.priority = priority
	heap.Fix(&s.waiters, w.index)
	return true
}

func (s *prioritySemaphore) wait(ctx context.Context, w *priorityWaiter, limit int) error {
	select {
	case <-w.ready:
		return nil
	case <-ctx.Done():
		s.mu.Lock()
		if w.index >= 0 {
			heap.Remove(&s.waiters, w.index)
			s.mu.Unlock()
			return ctx.Err()
		}
		s.mu.Unlock()
		// Already granted concurrently right as ctx cancelled — release immediately.
		<-w.ready
		s.release(limit)
		return ctx.Err()
	}
}

func (s *prioritySemaphore) release(limit int) {
	if limit < 1 {
		limit = 1
	}
	s.mu.Lock()
	s.active--
	for s.active < limit && len(s.waiters) > 0 {
		next := heap.Pop(&s.waiters).(*priorityWaiter)
		s.active++
		close(next.ready)
	}
	s.mu.Unlock()
}

func (a *App) ensureLocalSemaphore() *prioritySemaphore {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.localSem == nil {
		a.localSem = newPrioritySemaphore()
	}
	return a.localSem
}

func (a *App) effectiveSequences() int {
	a.mu.Lock()
	seq := a.config.Tuning.Sequences
	a.mu.Unlock()
	if seq <= 0 {
		return 4
	}
	return seq
}

type BatchLookupRequest struct {
	Items          []store.LookupItem `json:"items"`
	Routing        string             `json:"routing,omitempty"`
	Model          string             `json:"model,omitempty"`
	DictionaryOnly bool               `json:"dictionary_only,omitempty"`
	Warmup         *bool              `json:"warmup,omitempty"`
}

func (a *App) translateLookup(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	trace := r.Header.Get("traceparent")
	started := time.Now()

	var req BatchLookupRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20))
	if err := dec.Decode(&req); err != nil {
		fail(w, 400, "invalid_json")
		return
	}
	if len(req.Items) == 0 || len(req.Items) > 512 {
		fail(w, 400, "translation_input_limit")
		return
	}
	for i := range req.Items {
		if strings.TrimSpace(req.Items[i].Source) == "" || len(req.Items[i].Source) > 24000 {
			fail(w, 400, "translation_input_limit")
			return
		}
		if strings.TrimSpace(req.Items[i].TargetLang) == "" {
			root.mu.Lock()
			defTgt := root.config.DefaultTargetLang
			root.mu.Unlock()
			if defTgt == "" {
				defTgt = "zh-CN"
			}
			req.Items[i].TargetLang = defTgt
		}
	}

	root.mu.Lock()
	routing := strings.TrimSpace(req.Routing)
	if routing == "" {
		routing = root.config.TranslateRouting
	}
	if routing == "" {
		routing = "local-first"
	}
	root.mu.Unlock()
	if routing != "local-first" && routing != "local-only" && routing != "cloud-only" {
		fail(w, 400, "invalid_routing")
		return
	}

	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}

	prefScope, fallScope, _, _, target := root.resolveScopes(routing, req.Model)
	res, err := st.LookupBatch(r.Context(), req.Items, store.LookupOptions{
		PreferredScope: prefScope,
		FallbackScope:  fallScope,
		DictionaryOnly: req.DictionaryOnly,
	})
	if err != nil {
		fail(w, 500, err.Error())
		return
	}

	// Segments that are only terms or identifiers are answered as written, without waking a model.
	customTerms := root.customProtectedTerms()
	for i, item := range req.Items {
		if res.Translations[i] == nil && keepsOriginal(item.Source, customTerms) {
			kept := item.Source
			res.Translations[i] = &kept
			res.Sources[i] = "term"
			res.Hits++
		}
	}

	runtimeState := "stopped"
	if target != nil {
		runtimeState = target.stateSnapshot().State
	}
	warmupAllowed := req.Warmup == nil || *req.Warmup
	if res.Hits < len(req.Items) && warmupAllowed && routing != "cloud-only" && target != nil {
		target.mu.Lock()
		autoStart := target.config.AutoStart
		target.mu.Unlock()
		if autoStart {
			runtimeState = target.triggerAsyncWarmup(trace)
		}
	}

	slog.Info(
		"translation.stage",
		"traceId", traceRoot(trace),
		"phase", "translate.lookup",
		"outcome", "success",
		"items", len(req.Items),
		"hits", res.Hits,
		"runtimeState", runtimeState,
		"durationMs", time.Since(started).Milliseconds(),
		"code.file.path", "internal/app/translate_stream.go",
		"code.function.name", "translateLookup",
	)

	writeJSON(w, 200, map[string]any{
		"translations":      res.Translations,
		"sources":           res.Sources,
		"hits":              res.Hits,
		"runtime_state":     runtimeState,
		"extension_version": root.ExtensionBundleVersion(),
	})
}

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

type streamPlaces struct {
	sem    *prioritySemaphore
	places map[int]*priorityWaiter
}

type StreamPriorityRequest struct {
	StreamID string `json:"stream_id"`
	Updates  []struct {
		Index    int `json:"index"`
		Priority int `json:"priority"`
	} `json:"updates"`
}

func validStreamID(id string) bool {
	if id == "" || len(id) > 64 {
		return false
	}
	for _, c := range id {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-') {
			return false
		}
	}
	return true
}

func clampPriority(p int) int {
	if p < 0 {
		return 0
	}
	if p > 3 {
		return 3
	}
	return p
}

// translatePriority lets the extension reorder segments it has already queued when the viewport or tab focus changes.
func (a *App) translatePriority(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var req StreamPriorityRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		fail(w, 400, "invalid_json")
		return
	}
	if !validStreamID(req.StreamID) || len(req.Updates) == 0 || len(req.Updates) > 256 {
		fail(w, 400, "translation_input_limit")
		return
	}
	root.streamMu.Lock()
	entry := root.streamQueues[req.StreamID]
	root.streamMu.Unlock()
	updated := 0
	if entry != nil {
		for _, u := range req.Updates {
			if place := entry.places[u.Index]; place != nil && entry.sem.reprioritize(place, clampPriority(u.Priority)) {
				updated++
			}
		}
	}
	slog.Info("translation.stage", "traceId", traceRoot(r.Header.Get("traceparent")), "phase", "translate.priority", "outcome", "success", "items", len(req.Updates), "updated", updated, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translatePriority")
	writeJSON(w, 200, map[string]any{"updated": updated})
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

	// Fast check cache first in case another tab/stream just populated any segment
	pendingSegs := make([]StreamSegmentInput, 0, len(req.Segments))
	completedCount := 0
	failedCount := 0
	var countMu sync.Mutex

	if st != nil {
		lookupItems := make([]store.LookupItem, len(req.Segments))
		for i, seg := range req.Segments {
			lookupItems[i] = store.LookupItem{
				Source:     seg.Source,
				SourceLang: srcLang,
				TargetLang: tgtLang,
				Domain:     req.Domain,
			}
		}
		if cached, err := st.LookupBatch(streamCtx, lookupItems, store.LookupOptions{
			PreferredScope: prefScope,
			FallbackScope:  fallScope,
		}); err == nil {
			for i, seg := range req.Segments {
				if cached.Translations[i] != nil {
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
			pendingSegs = append(pendingSegs, req.Segments...)
		}
	} else {
		pendingSegs = append(pendingSegs, req.Segments...)
	}

	customTerms := root.customProtectedTerms()
	modelSegs := pendingSegs[:0]
	for _, seg := range pendingSegs {
		if keepsOriginal(seg.Source, customTerms) {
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
		return
	}

	// Coordinate local engine readiness & cold-start state
	localReadyCh := make(chan struct{})
	var localStartErr error
	var localErrMu sync.RWMutex
	getLocalErr := func() error {
		localErrMu.RLock()
		defer localErrMu.RUnlock()
		return localStartErr
	}
	setLocalErr := func(e error) {
		localErrMu.Lock()
		localStartErr = e
		localErrMu.Unlock()
	}

	isLocalImmediatelyReady := false
	if routing != "cloud-only" {
		if target == nil {
			setLocalErr(errors.New("deployment_unknown"))
			close(localReadyCh)
		} else if target.isEngineReady() {
			isLocalImmediatelyReady = true
			close(localReadyCh)
		} else {
			target.mu.Lock()
			autoStart := target.config.AutoStart
			target.mu.Unlock()
			if !autoStart && target.stateSnapshot().State == "stopped" {
				setLocalErr(errors.New("runtime_stopped"))
				close(localReadyCh)
			} else {
				warmState := target.triggerAsyncWarmup(trace)
				snap := target.stateSnapshot()
				if warmState == "cooldown" {
					setLocalErr(errors.New("runtime_cooldown"))
					close(localReadyCh)
				} else if warmState != "running" && warmState != "loading" {
					setLocalErr(errors.New(warmState))
					close(localReadyCh)
				} else {
					var elapsedMs int64
					if snap.StartedAt != nil {
						elapsedMs = time.Since(*snap.StartedAt).Milliseconds()
					}
					_ = sendEvent(map[string]any{
						"type":         "stage",
						"state":        "loading",
						"stage":        snap.Stage,
						"elapsed_ms":   elapsedMs,
						"estimated_ms": snap.EstimatedMs,
					})
					go func() {
						defer close(localReadyCh)
						err := target.ensureEngine(streamCtx, trace)
						if err != nil {
							setLocalErr(err)
						}
					}()
					if routing == "local-only" || !cloudReady {
						go func() {
							ticker := time.NewTicker(time.Second)
							defer ticker.Stop()
							for {
								select {
								case <-localReadyCh:
									return
								case <-streamCtx.Done():
									return
								case <-ticker.C:
									sn := target.stateSnapshot()
									var el int64
									if sn.StartedAt != nil {
										el = time.Since(*sn.StartedAt).Milliseconds()
									}
									_ = sendEvent(map[string]any{
										"type":         "stage",
										"state":        sn.State,
										"stage":        sn.Stage,
										"elapsed_ms":   el,
										"estimated_ms": sn.EstimatedMs,
									})
								}
							}
						}()
					}
				}
			}
		}
	} else {
		close(localReadyCh)
	}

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
				_ = sendEvent(ev)
			} else {
				errCode := "translation_failed"
				if err != nil {
					errCode = err.Error()
				}
				countMu.Lock()
				failedCount++
				countMu.Unlock()
				slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.segment", "outcome", "failed", "index", seg.Index, "channel", channel, "error", errCode, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
				_ = sendEvent(map[string]any{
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
	_ = sendEvent(map[string]any{
		"type":      "done",
		"completed": completedCount,
		"failed":    failedCount,
	})
}
