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

	routing := strings.TrimSpace(req.Routing)
	if routing != "" && routing != "local-first" && routing != "local-only" && routing != "cloud-only" && routing != "auto" {
		fail(w, 400, "invalid_routing")
		return
	}

	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}

	root.mu.Lock()
	fallbackAny := root.config.CacheFallbackAny
	root.mu.Unlock()
	scopes, _, target := root.resolveRoutePlan(routing, req.Model)
	res, err := st.LookupBatch(r.Context(), req.Items, store.LookupOptions{
		Scopes:         scopes,
		FallbackAny:    fallbackAny,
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

type routeWaiter struct {
	mu     sync.Mutex
	sem    *prioritySemaphore
	waiter *priorityWaiter
}

func (rw *routeWaiter) set(sem *prioritySemaphore, w *priorityWaiter) {
	rw.mu.Lock()
	rw.sem = sem
	rw.waiter = w
	rw.mu.Unlock()
}

func (rw *routeWaiter) reprioritize(priority int) bool {
	rw.mu.Lock()
	sem := rw.sem
	w := rw.waiter
	rw.mu.Unlock()
	if sem == nil || w == nil {
		return false
	}
	return sem.reprioritize(w, priority)
}

type streamPlaces struct {
	places map[int]*routeWaiter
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
			if place := entry.places[u.Index]; place != nil && place.reprioritize(clampPriority(u.Priority)) {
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
	if routing != "" && routing != "local-first" && routing != "local-only" && routing != "cloud-only" && routing != "auto" {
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
			Scopes:      scopes,
			FallbackAny: cfg.CacheFallbackAny,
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
	if hasLocalRoute {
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
					if !hasCloudRoute {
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

	if target != nil && hasLocalRoute {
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

	br := root.ensureBreakers()
	runCloudRoute := func(rt routeEntry, seg StreamSegmentInput, rw *routeWaiter) (string, error) {
		ok, isProbe := br.allow(rt.id)
		if !ok {
			return "", errors.New("route_unavailable")
		}
		chSem := root.ensureChannelSemaphore(rt.id)
		w := chSem.reserve(cloudChannelConcurrency, seg.Priority)
		if rw != nil {
			rw.set(chSem, w)
		}
		if err := chSem.wait(streamCtx, w, cloudChannelConcurrency); err != nil {
			if isProbe {
				br.releaseProbe(rt.id)
			}
			if rw != nil {
				rw.set(nil, nil)
			}
			return "", errors.New("cancelled")
		}
		defer func() {
			if rw != nil {
				rw.set(nil, nil)
			}
			chSem.release(cloudChannelConcurrency)
		}()
		tr, _, err := root.translateViaChannel(streamCtx, rt.channel, "", seg.Source, tgtLang, trace, true)
		if err != nil {
			if isPermanentRouteError(err) {
				br.recordPermanent(rt.id, err.Error())
			} else if isTransientRouteError(err) {
				br.recordTransient(rt.id, err.Error(), routeErrorRetryAfter(err))
			} else if isProbe {
				br.releaseProbe(rt.id)
			}
			return "", err
		}
		br.recordSuccess(rt.id)
		return tr, nil
	}

	// Track active route waiter per segment so /translate/priority works across all routes.
	routeWaiters := make([]*routeWaiter, len(pendingSegs))
	for i := range pendingSegs {
		routeWaiters[i] = &routeWaiter{}
	}
	if req.StreamID != "" {
		byIndex := make(map[int]*routeWaiter, len(pendingSegs))
		for i, seg := range pendingSegs {
			byIndex[seg.Index] = routeWaiters[i]
		}
		root.streamMu.Lock()
		if root.streamQueues == nil {
			root.streamQueues = map[string]*streamPlaces{}
		}
		root.streamQueues[req.StreamID] = &streamPlaces{places: byIndex}
		root.streamMu.Unlock()
		defer func() {
			root.streamMu.Lock()
			delete(root.streamQueues, req.StreamID)
			root.streamMu.Unlock()
		}()
	}

	// Line up for the local model by priority, then request order, before the workers start racing.
	var localSem *prioritySemaphore
	var localLimit int
	places := make([]*priorityWaiter, len(pendingSegs))
	coldViewportCloud := localIsFirst && cfg.ColdStartFastlane && !isLocalImmediatelyReady && hasCloudRoute
	if target != nil && hasLocalRoute && localIsFirst {
		localSem = target.ensureLocalSemaphore()
		localLimit = target.effectiveSequences()
		order := make([]int, len(pendingSegs))
		for i := range order {
			order[i] = i
		}
		sort.SliceStable(order, func(x, y int) bool {
			return pendingSegs[order[x]].Priority < pendingSegs[order[y]].Priority
		})
		for _, i := range order {
			if coldViewportCloud && pendingSegs[i].Priority == 0 {
				continue
			}
			places[i] = localSem.reserve(localLimit, pendingSegs[i].Priority)
			routeWaiters[i].set(localSem, places[i])
		}
	}

	runLocal := func(seg StreamSegmentInput, place **priorityWaiter, rw *routeWaiter) (string, error) {
		select {
		case <-localReadyCh:
		case <-streamCtx.Done():
			return "", errors.New("cancelled")
		}
		if err := getLocalErr(); err != nil {
			return "", err
		}
		if localSem == nil {
			localSem = target.ensureLocalSemaphore()
			localLimit = target.effectiveSequences()
		}
		w := *place
		*place = nil
		if w == nil {
			w = localSem.reserve(localLimit, seg.Priority)
		}
		if rw != nil {
			rw.set(localSem, w)
		}
		if err := localSem.wait(streamCtx, w, localLimit); err != nil {
			if rw != nil {
				rw.set(nil, nil)
			}
			return "", errors.New("cancelled")
		}
		defer func() {
			if rw != nil {
				rw.set(nil, nil)
			}
			localSem.release(localLimit)
		}()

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
		rw := routeWaiters[i]
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() {
				if place != nil && localSem != nil {
					localSem.cancel(place, localLimit)
				}
			}()
			if streamCtx.Err() != nil {
				return
			}

			var tr, channel, routeID, modelName, scopeUsed, fallbackReason string
			var err error
			triedFastlaneIdx := -1

			// Cold-start viewport fast path: while local (first route) is loading, viewport segments (priority 0) try next available cloud route first.
			if localIsFirst && cfg.ColdStartFastlane && seg.Priority == 0 && firstCloudIdx >= 0 {
				localCurrentlyReady := isLocalImmediatelyReady
				if !localCurrentlyReady {
					select {
					case <-localReadyCh:
						localCurrentlyReady = getLocalErr() == nil
					default:
					}
				}
				if !localCurrentlyReady {
					for ci := firstCloudIdx; ci < len(routes); ci++ {
						rt := routes[ci]
						if rt.kind == "local" {
							continue
						}
						cTr, cErr := runCloudRoute(rt, seg, rw)
						if cErr == nil {
							tr = cTr
							channel = "cloud"
							routeID = rt.id
							modelName = rt.model
							scopeUsed = rt.scope
							fallbackReason = "cold_start_viewport"
							err = nil
							break
						}
						triedFastlaneIdx = ci
						if cErr.Error() != "route_unavailable" {
							break
						}
					}
				}
			}

			if tr == "" {
				err = errors.New("no_available_route")
				for ri, rt := range routes {
					if streamCtx.Err() != nil {
						return
					}
					if ri == triedFastlaneIdx {
						continue
					}
					if rt.kind == "local" {
						lTr, lErr := runLocal(seg, &place, rw)
						if lErr == nil {
							tr = lTr
							channel = "local"
							routeID = "local"
							modelName = rt.model
							scopeUsed = rt.scope
							err = nil
							break
						}
						if fallbackReason == "" && ri == 0 {
							fallbackReason = lErr.Error()
						}
						err = lErr
						continue
					}
					cTr, cErr := runCloudRoute(rt, seg, rw)
					if cErr == nil {
						tr = cTr
						channel = "cloud"
						routeID = rt.id
						modelName = rt.model
						scopeUsed = rt.scope
						err = nil
						break
					}
					if fallbackReason == "" && ri == 0 {
						fallbackReason = cErr.Error()
					}
					err = cErr
				}
			}

			if streamCtx.Err() != nil {
				return
			}

			if err == nil && tr != "" {
				if st != nil && scopeUsed != "" {
					_ = st.EnqueueModelCache([]store.ModelCacheEntry{{
						Source:      seg.Source,
						Translation: tr,
						SourceLang:  srcLang,
						TargetLang:  tgtLang,
						Channel:     channel,
						Scope:       scopeUsed,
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
					"route_id":    routeID,
					"model":       modelName,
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
				slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.segment", "outcome", "failed", "index", seg.Index, "channel", channel, "route_id", routeID, "error", errCode, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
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
