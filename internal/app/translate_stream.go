package app

import (
	"bytes"
	"container/heap"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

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
	mu       sync.Mutex
	limit    int
	active   int
	seq      int64
	waiters  priorityQueue
	onChange func()
}

func newPrioritySemaphore() *prioritySemaphore {
	return &prioritySemaphore{limit: 1}
}

func newPrioritySemaphoreWithLimit(limit int) *prioritySemaphore {
	if limit < 1 {
		limit = 1
	}
	return &prioritySemaphore{limit: limit}
}

func (s *prioritySemaphore) effectiveLimitLocked() int {
	if s.limit < 1 {
		return 1
	}
	return s.limit
}

func (s *prioritySemaphore) wakeLocked() {
	limit := s.effectiveLimitLocked()
	for s.active < limit && len(s.waiters) > 0 {
		next := heap.Pop(&s.waiters).(*priorityWaiter)
		s.active++
		close(next.ready)
	}
}

// setLimit updates the semaphore concurrency limit dynamically.
// Lowering the limit never interrupts active holders; raising it wakes queued waiters immediately.
func (s *prioritySemaphore) setLimit(limit int) {
	if limit < 1 {
		limit = 1
	}
	s.mu.Lock()
	changed := s.limit != limit
	prevActive := s.active
	s.limit = limit
	s.wakeLocked()
	changed = changed || s.active != prevActive
	cb := s.onChange
	s.mu.Unlock()
	if changed && cb != nil {
		cb()
	}
}

func (s *prioritySemaphore) snapshot() (limit, active, waiting int) {
	s.mu.Lock()
	limit = s.effectiveLimitLocked()
	active = s.active
	waiting = len(s.waiters)
	s.mu.Unlock()
	return limit, active, waiting
}

// reserve takes a place in line immediately, so places reserved in order are served in that order within a priority.
func (s *prioritySemaphore) reserve(priority int) *priorityWaiter {
	s.mu.Lock()
	s.seq++
	w := &priorityWaiter{
		priority: priority,
		seq:      s.seq,
		ready:    make(chan struct{}),
		index:    -1,
	}
	if s.active < s.effectiveLimitLocked() && len(s.waiters) == 0 {
		s.active++
		close(w.ready)
		cb := s.onChange
		s.mu.Unlock()
		if cb != nil {
			cb()
		}
		return w
	}
	heap.Push(&s.waiters, w)
	cb := s.onChange
	s.mu.Unlock()
	if cb != nil {
		cb()
	}
	return w
}

// cancel gives back a reserved place that will not be used.
func (s *prioritySemaphore) cancel(w *priorityWaiter) {
	s.mu.Lock()
	if w.index >= 0 {
		heap.Remove(&s.waiters, w.index)
		cb := s.onChange
		s.mu.Unlock()
		if cb != nil {
			cb()
		}
		return
	}
	s.mu.Unlock()
	s.release()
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

func (s *prioritySemaphore) wait(ctx context.Context, w *priorityWaiter) error {
	select {
	case <-w.ready:
		return nil
	case <-ctx.Done():
		s.mu.Lock()
		if w.index >= 0 {
			heap.Remove(&s.waiters, w.index)
			cb := s.onChange
			s.mu.Unlock()
			if cb != nil {
				cb()
			}
			return ctx.Err()
		}
		s.mu.Unlock()
		// Already granted concurrently right as ctx cancelled — release immediately.
		<-w.ready
		s.release()
		return ctx.Err()
	}
}

func (s *prioritySemaphore) release() {
	s.mu.Lock()
	s.active--
	s.wakeLocked()
	cb := s.onChange
	s.mu.Unlock()
	if cb != nil {
		cb()
	}
}

func (a *App) ensureLocalSemaphore() *prioritySemaphore {
	root := a.root()
	a.mu.Lock()
	if a.localSem == nil {
		sem := newPrioritySemaphore()
		sem.onChange = func() {
			root.markLiveDirty()
		}
		a.localSem = sem
	}
	sem := a.localSem
	a.mu.Unlock()
	return sem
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
	if status, code := decodeCompat(w, r, 8<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if len(req.Items) == 0 {
		fail(w, 400, "translation_input_empty")
		return
	}
	if len(req.Items) > maxTranslationSegments {
		fail(w, 400, "translation_too_many_segments")
		return
	}
	totalRunes := 0
	for i := range req.Items {
		trimmed := strings.TrimSpace(req.Items[i].Source)
		if trimmed == "" {
			fail(w, 400, "translation_input_empty")
			return
		}
		segRunes := utf8.RuneCountInString(req.Items[i].Source)
		if segRunes > maxTranslationSegmentChars {
			fail(w, 400, "translation_segment_too_long")
			return
		}
		totalRunes += segRunes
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
	if totalRunes > maxTranslationTotalChars {
		fail(w, 400, "translation_total_too_long")
		return
	}

	if explicitModel := strings.TrimSpace(req.Model); explicitModel != "" {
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

	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}

	root.mu.Lock()
	fallbackAny := root.config.CacheFallbackAny
	root.mu.Unlock()
	scopes, _, target := root.resolveRoutePlan(routing, req.Model)
	clientType := root.statsClientFromRequest(r).Type
	baseMatcher := getStaticTermMatcher(root.customProtectedTerms())

	glossaryStart := time.Now()
	metas := make([]segmentMeta, len(req.Items))
	itemScopes := make([][]string, len(req.Items))
	hasCustomScopes := false
	for i, it := range req.Items {
		m := root.computeSegmentMeta(it.TargetLang, it.Source, baseMatcher, false)
		metas[i] = m
		if m.glossaryDigest != "" {
			itemScopes[i] = itemScopesWithGlossarySuffix(scopes, m.glossaryDigest)
			hasCustomScopes = true
		}
	}
	glossaryMs := time.Since(glossaryStart).Milliseconds()

	dbStart := time.Now()
	lookupOpts := store.LookupOptions{
		Scopes:         scopes,
		FallbackAny:    fallbackAny,
		DictionaryOnly: req.DictionaryOnly,
		MinCacheTier:   root.minCacheTierForRouting(routing),
	}
	if hasCustomScopes {
		lookupOpts.ItemScopes = itemScopes
	}
	res, err := st.LookupBatch(r.Context(), req.Items, lookupOpts)
	dbLookupMs := time.Since(dbStart).Milliseconds()
	if err != nil {
		fail(w, 500, err.Error())
		return
	}

	// Segments that are only terms or identifiers are answered as written, without waking a model.
	keepsStart := time.Now()
	for i, item := range req.Items {
		if res.Translations[i] == nil {
			if keepsOriginalWithExtra(item.Source, baseMatcher, metas[i].extraKeepTerms) {
				kept := item.Source
				res.Translations[i] = &kept
				res.Sources[i] = "term"
				res.Hits++
			}
		}
	}
	keepsOriginalMs := time.Since(keepsStart).Milliseconds()

	runtimeState := "stopped"
	if target != nil {
		runtimeState = target.stateSnapshot().State
	}
	warmupAllowed := req.Warmup == nil || *req.Warmup
	if res.Hits < len(req.Items) && warmupAllowed && root.shouldWarmLocal(routing, target) {
		target.mu.Lock()
		autoStart := target.config.AutoStart
		target.mu.Unlock()
		if autoStart {
			runtimeState = target.triggerAsyncWarmup(trace)
		}
	}

	totalMs := time.Since(started).Milliseconds()
	logAttrs := []any{
		"traceId", traceRoot(trace),
		"phase", "translate.lookup",
		"outcome", "success",
		"clientType", clientType,
		"items", len(req.Items),
		"hits", res.Hits,
		"runtimeState", runtimeState,
		"glossaryMs", glossaryMs,
		"keepsOriginalMs", keepsOriginalMs,
		"dbLookupMs", dbLookupMs,
		"durationMs", totalMs,
		"code.file.path", "internal/app/translate_stream.go",
		"code.function.name", "translateLookup",
	}
	if totalMs >= 100 {
		slog.Warn("translation.stage", logAttrs...)
	} else {
		slog.Info("translation.stage", logAttrs...)
	}

	root.recordStatLookupBatch(r, req.Items, res)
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
	mu         sync.Mutex
	sem        *prioritySemaphore
	waiter     *priorityWaiter
	onPriority func(priority int) bool
}

func (rw *routeWaiter) set(sem *prioritySemaphore, w *priorityWaiter) {
	rw.mu.Lock()
	rw.sem = sem
	rw.waiter = w
	rw.onPriority = nil
	rw.mu.Unlock()
}

func (rw *routeWaiter) setCallback(fn func(priority int) bool) {
	rw.mu.Lock()
	rw.sem = nil
	rw.waiter = nil
	rw.onPriority = fn
	rw.mu.Unlock()
}

func (rw *routeWaiter) reprioritize(priority int) bool {
	rw.mu.Lock()
	fn := rw.onPriority
	sem := rw.sem
	w := rw.waiter
	rw.mu.Unlock()
	if fn != nil {
		return fn(priority)
	}
	if sem == nil || w == nil {
		return false
	}
	return sem.reprioritize(w, priority)
}

type streamPlaces struct {
	mu     sync.Mutex
	owner  string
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
	if status, code := decodeCompat(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if !validStreamID(req.StreamID) {
		fail(w, 400, "invalid_stream_id")
		return
	}
	if len(req.Updates) == 0 {
		fail(w, 400, "translation_input_empty")
		return
	}
	if len(req.Updates) > maxTranslationSegments {
		fail(w, 400, "translation_too_many_segments")
		return
	}
	callerID := root.callerIdentity(r)
	root.streamMu.Lock()
	entry := root.streamQueues[req.StreamID]
	root.streamMu.Unlock()
	updated := 0
	if entry != nil {
		if entry.owner != callerID {
			fail(w, 403, "forbidden")
			return
		}
		entry.mu.Lock()
		for _, u := range req.Updates {
			if place := entry.places[u.Index]; place != nil && place.reprioritize(clampPriority(u.Priority)) {
				updated++
			}
		}
		entry.mu.Unlock()
	}
	slog.Info("translation.stage", "traceId", traceRoot(r.Header.Get("traceparent")), "phase", "translate.priority", "outcome", "success", "items", len(req.Updates), "updated", updated, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translatePriority")
	writeJSON(w, 200, map[string]any{"updated": updated})
}

type tabSessionKey struct {
	owner string
	tabID int
}

type tabStreamHandle struct {
	cancel    context.CancelFunc
	preemptCh chan struct{}
	once      sync.Once
}

func (h *tabStreamHandle) preempt() {
	h.once.Do(func() {
		close(h.preemptCh)
	})
	h.cancel()
}

type tabSessionEntry struct {
	sessionID string
	cancels   map[string]*tabStreamHandle
}

type appTabSessions struct {
	mu       sync.Mutex
	sessions map[tabSessionKey]*tabSessionEntry
}

var tabSessionsRegistry sync.Map // map[*App]*appTabSessions

func getAppTabSessions(root *App) *appTabSessions {
	if v, ok := tabSessionsRegistry.Load(root); ok {
		return v.(*appTabSessions)
	}
	ts := &appTabSessions{sessions: make(map[tabSessionKey]*tabSessionEntry)}
	actual, _ := tabSessionsRegistry.LoadOrStore(root, ts)
	return actual.(*appTabSessions)
}

func (a *App) registerTabStreamOwned(ctx context.Context, owner string, tabID int, sessionID string) (context.Context, <-chan struct{}, func()) {
	streamCtx, cancel := context.WithCancel(ctx)
	preemptCh := make(chan struct{})
	if tabID <= 0 || sessionID == "" {
		return streamCtx, preemptCh, cancel
	}
	streamKey := randomToken()[:12]
	tsKey := tabSessionKey{owner: owner, tabID: tabID}
	handle := &tabStreamHandle{cancel: cancel, preemptCh: preemptCh}

	store := getAppTabSessions(a)
	store.mu.Lock()
	prev := store.sessions[tsKey]
	if prev != nil && prev.sessionID != sessionID {
		for _, h := range prev.cancels {
			h.preempt()
		}
		prev = nil
	}
	if prev == nil {
		prev = &tabSessionEntry{
			sessionID: sessionID,
			cancels:   make(map[string]*tabStreamHandle),
		}
		store.sessions[tsKey] = prev
	}
	prev.cancels[streamKey] = handle
	store.mu.Unlock()

	cleanup := func() {
		cancel()
		store.mu.Lock()
		if cur := store.sessions[tsKey]; cur != nil && cur.sessionID == sessionID {
			delete(cur.cancels, streamKey)
			if len(cur.cancels) == 0 {
				delete(store.sessions, tsKey)
			}
		}
		store.mu.Unlock()
	}
	return streamCtx, preemptCh, cleanup
}

type streamTranslateResult struct {
	tr                 string
	channel            string
	routeID            string
	modelName          string
	scopeUsed          string
	detectedSourceLang string
	fallbackReason     string
	retryAfterSecs     int
	err                error
}

type inflightTranslation struct {
	mu      sync.Mutex
	waiters int
	done    chan struct{}
	cancel  context.CancelFunc
	result  streamTranslateResult
}

type appInflightTable struct {
	mu    sync.Mutex
	calls map[string]*inflightTranslation
}

var (
	inflightRegistry sync.Map // map[*App]*appInflightTable
	flightWGRegistry sync.Map // map[*App]*sync.WaitGroup
)

func getAppFlightWG(root *App) *sync.WaitGroup {
	if v, ok := flightWGRegistry.Load(root); ok {
		return v.(*sync.WaitGroup)
	}
	wg := &sync.WaitGroup{}
	actual, _ := flightWGRegistry.LoadOrStore(root, wg)
	return actual.(*sync.WaitGroup)
}

// waitStreamFlights waits up to timeout for background stream flight goroutines to exit.
// Returns true if all flights finished before timeout.
func waitStreamFlights(root *App, timeout time.Duration) bool {
	v, ok := flightWGRegistry.Load(root)
	if !ok {
		return true
	}
	wg := v.(*sync.WaitGroup)
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func getAppInflight(root *App) *appInflightTable {
	if v, ok := inflightRegistry.Load(root); ok {
		return v.(*appInflightTable)
	}
	tbl := &appInflightTable{calls: make(map[string]*inflightTranslation)}
	actual, _ := inflightRegistry.LoadOrStore(root, tbl)
	return actual.(*appInflightTable)
}

func inflightCounts(root *App) (unique, coalesced int) {
	v, ok := inflightRegistry.Load(root)
	if !ok {
		return 0, 0
	}
	tbl := v.(*appInflightTable)
	tbl.mu.Lock()
	unique = len(tbl.calls)
	for _, call := range tbl.calls {
		call.mu.Lock()
		if call.waiters > 1 {
			coalesced += call.waiters - 1
		}
		call.mu.Unlock()
	}
	tbl.mu.Unlock()
	return unique, coalesced
}

func inflightUniqueCount(root *App) int {
	unique, _ := inflightCounts(root)
	return unique
}

func (a *App) registerTabStream(ctx context.Context, tabID int, sessionID string) (context.Context, func()) {
	sctx, _, cleanup := a.registerTabStreamOwned(ctx, "", tabID, sessionID)
	return sctx, cleanup
}

func (a *App) validateTranslateStreamRequest(req *StreamTranslateRequest) (int, string, Config, map[int]bool, string, string, string) {
	root := a.root()
	if root.isUpdating() {
		return 503, "manager_updating", Config{}, nil, "", "", ""
	}
	if len(req.Segments) == 0 {
		return 400, "translation_input_empty", Config{}, nil, "", "", ""
	}
	seenIdx := make(map[int]bool, len(req.Segments))
	verbatimIdx := make(map[int]bool)
	translatableCount := 0
	totalRunes := 0
	for i := range req.Segments {
		seg := &req.Segments[i]
		if seg.Index < 0 {
			return 400, "invalid_segment_index", Config{}, nil, "", "", ""
		}
		if seenIdx[seg.Index] {
			return 400, "duplicate_segment_index", Config{}, nil, "", "", ""
		}
		seenIdx[seg.Index] = true
		if strings.TrimSpace(seg.Source) == "" {
			return 400, "translation_input_empty", Config{}, nil, "", "", ""
		}
		seg.Priority = clampPriority(seg.Priority)
		// ADR 0013: verbatim fenced code blocks are never routed, billed, or cached, so exclude them from C4 limits.
		if isVerbatimFencedCode(seg.Source) {
			verbatimIdx[seg.Index] = true
			continue
		}
		translatableCount++
		segRunes := utf8.RuneCountInString(seg.Source)
		if segRunes > maxTranslationSegmentChars {
			return 400, "translation_segment_too_long", Config{}, nil, "", "", ""
		}
		totalRunes += segRunes
	}
	if translatableCount > maxTranslationSegments {
		return 400, "translation_too_many_segments", Config{}, nil, "", "", ""
	}
	if totalRunes > maxTranslationTotalChars {
		return 400, "translation_total_too_long", Config{}, nil, "", "", ""
	}
	if req.StreamID != "" && !validStreamID(req.StreamID) {
		return 400, "invalid_stream_id", Config{}, nil, "", "", ""
	}

	root.mu.Lock()
	cfg := root.config
	root.mu.Unlock()

	if explicitModel := strings.TrimSpace(req.Model); explicitModel != "" {
		if _, err := root.resolveDeployment(explicitModel); err != nil {
			return 404, "deployment_unknown", Config{}, nil, "", "", ""
		}
	}

	routing := strings.TrimSpace(req.Routing)
	if routing != "" && routing != "local-first" && routing != "local-only" && routing != "cloud-only" && routing != "auto" {
		return 400, "invalid_routing", Config{}, nil, "", "", ""
	}
	if routing == "local-only" && !isLocalRouteEnabled(cfg) {
		return 503, "local_route_disabled", Config{}, nil, "", "", ""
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
	return 0, "", cfg, verbatimIdx, srcLang, tgtLang, routing
}

// RunTranslateStreamDirect runs the same core pipeline as POST /api/v1/translate/stream
// directly in-process (identified as manager UI) and emits each NDJSON record via onLine,
// bypassing Wails AssetServer response buffering.
func (a *App) RunTranslateStreamDirect(ctx context.Context, body []byte, trace string, onLine func(line []byte)) error {
	root := a.root()
	if len(body) > 8<<20 {
		return errors.New("payload_too_large")
	}
	var req StreamTranslateRequest
	dec := json.NewDecoder(bytes.NewReader(body))
	if err := dec.Decode(&req); err != nil {
		return errors.New("invalid_json")
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return errors.New("invalid_json")
	}
	status, code, cfg, verbatimIdx, srcLang, tgtLang, routing := root.validateTranslateStreamRequest(&req)
	if status != 0 {
		return errors.New(code)
	}
	if trace == "" {
		trace = "00-" + randomToken()[:32] + "-" + randomToken()[:16] + "-01"
	}
	httpReq, err := http.NewRequestWithContext(ctx, "POST", "http://localhost/api/v1/translate/stream", nil)
	if err != nil {
		return err
	}
	httpReq.Header.Set("Authorization", "Bearer "+root.token())
	httpReq.Header.Set("X-Mistral-UI", "1")
	httpReq.Header.Set("traceparent", trace)

	var writeMu sync.Mutex
	sendEvent := func(payload map[string]any) bool {
		writeMu.Lock()
		defer writeMu.Unlock()
		if ctx.Err() != nil {
			return false
		}
		b, err := json.Marshal(payload)
		if err != nil {
			return false
		}
		if onLine != nil {
			onLine(b)
		}
		return true
	}
	if conflict := root.runTranslateStream(ctx, httpReq, req, cfg, verbatimIdx, srcLang, tgtLang, routing, trace, "admin", sendEvent); conflict != "" {
		return errors.New(conflict)
	}
	return nil
}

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
	failedCount := 0
	detectedSourceLang := ""
	var countMu sync.Mutex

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

	// Coordinate local engine readiness & cold-start state.
	// When local is NOT the first available route, localReadyCh is created lazily
	// only if a segment actually fails preceding cloud routes and falls back to local.
	var localReadyMu sync.Mutex
	var localReadyCh chan struct{}
	localStarted := false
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
	getLocalReadyCh := func() chan struct{} {
		localReadyMu.Lock()
		ch := localReadyCh
		localReadyMu.Unlock()
		return ch
	}

	isLocalImmediatelyReady := false
	shouldWarmEager := hasLocalRoute && root.shouldWarmLocal(routing, target)
	ensureLocalStarted := func() chan struct{} {
		localReadyMu.Lock()
		if localStarted {
			ch := localReadyCh
			localReadyMu.Unlock()
			return ch
		}
		localStarted = true
		ch := make(chan struct{})
		localReadyCh = ch
		localReadyMu.Unlock()

		if target == nil {
			setLocalErr(errors.New("deployment_unknown"))
			close(ch)
			return ch
		}
		if target.isEngineReady() {
			close(ch)
			return ch
		}
		target.mu.Lock()
		autoStart := target.config.AutoStart
		target.mu.Unlock()
		if !autoStart && target.stateSnapshot().State == "stopped" {
			setLocalErr(errors.New("runtime_stopped"))
			close(ch)
			return ch
		}
		warmState := target.triggerAsyncWarmup(trace)
		snap := target.stateSnapshot()
		if warmState == "cooldown" {
			setLocalErr(errors.New("runtime_cooldown"))
			close(ch)
			return ch
		}
		if warmState != "running" && warmState != "loading" {
			setLocalErr(errors.New(warmState))
			close(ch)
			return ch
		}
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
		flightWG.Add(1)
		go func() {
			defer flightWG.Done()
			defer close(ch)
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
					case <-ch:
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
		return ch
	}

	if hasLocalRoute {
		if target != nil && target.isEngineReady() {
			isLocalImmediatelyReady = true
			ensureLocalStarted()
		} else if shouldWarmEager {
			ensureLocalStarted()
		}
	}

	localActiveEager := target != nil && (isLocalImmediatelyReady || shouldWarmEager)
	if localActiveEager {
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
	runCloudRoute := func(ctx context.Context, rt routeEntry, seg StreamSegmentInput, prio int, rw *routeWaiter, matchedGlossary []store.GlossaryEntry, segStat *segmentStatTracker) (string, string, error) {
		ok, isProbe := br.allow(rt.id)
		if !ok {
			return "", "", errors.New("route_unavailable")
		}
		chLim := root.ensureChannelLimiter(rt.id)
		chSem := chLim.sem
		w := chSem.reserve(prio)
		if rw != nil {
			rw.set(chSem, w)
		}
		if err := chSem.wait(ctx, w); err != nil {
			if isProbe {
				br.releaseProbe(rt.id)
			}
			if rw != nil {
				rw.set(nil, nil)
			}
			return "", "", errors.New("cancelled")
		}
		defer func() {
			if rw != nil {
				rw.set(nil, nil)
			}
			chSem.release()
		}()
		callStarted := time.Now()
		tr, _, detectedLang, callsMade, err := root.translateViaChannelWithGlossaryCalls(ctx, rt.channel, "", seg.Source, tgtLang, trace, matchedGlossary)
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
	type segGroup struct {
		leader  StreamSegmentInput
		members []StreamSegmentInput
		key     string
	}
	groups := make([]*segGroup, 0, len(pendingSegs))
	groupByKey := make(map[string]*segGroup, len(pendingSegs))
	for _, seg := range pendingSegs {
		dk := seg.Source + "\x00" + srcLang + "\x00" + tgtLang + "\x00" + routePlanKey
		if g, ok := groupByKey[dk]; ok {
			g.members = append(g.members, seg)
			if seg.Priority < g.leader.Priority {
				g.leader.Priority = seg.Priority
			}
			continue
		}
		g := &segGroup{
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
	var localSem *prioritySemaphore
	if target != nil && hasLocalRoute {
		localSem = target.ensureLocalSemaphore()
		localSem.setLimit(target.effectiveSequences())
	}

	// Line up for the local model by priority, then request order, before the workers start racing.
	places := make([]*priorityWaiter, len(groups))
	coldViewportCloud := localIsFirst && cfg.ColdStartFastlane && !isLocalImmediatelyReady && hasCloudRoute
	if target != nil && hasLocalRoute && localIsFirst {
		order := make([]int, len(groups))
		for i := range order {
			order[i] = i
		}
		sort.SliceStable(order, func(x, y int) bool {
			return groups[order[x]].leader.Priority < groups[order[y]].leader.Priority
		})
		for _, i := range order {
			if coldViewportCloud && groups[i].leader.Priority == 0 {
				continue
			}
			places[i] = localSem.reserve(groups[i].leader.Priority)
			routeWaiters[i].set(localSem, places[i])
		}
	}

	runLocal := func(ctx context.Context, seg StreamSegmentInput, place **priorityWaiter, rw *routeWaiter, segStat *segmentStatTracker) (string, string, error) {
		if target != nil && !localActiveEager {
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
		readyCh := ensureLocalStarted()
		select {
		case <-readyCh:
		case <-ctx.Done():
			return "", "", errors.New("cancelled")
		}
		if err := getLocalErr(); err != nil {
			return "", "", err
		}
		w := *place
		*place = nil
		if w == nil {
			w = localSem.reserve(seg.Priority)
		}
		if rw != nil {
			rw.set(localSem, w)
		}
		if err := localSem.wait(ctx, w); err != nil {
			if rw != nil {
				rw.set(nil, nil)
			}
			return "", "", errors.New("cancelled")
		}
		defer func() {
			if rw != nil {
				rw.set(nil, nil)
			}
			localSem.release()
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
			return "", "", errors.New("engine_exited")
		}
		if segStat != nil {
			segStat.req("local", modelName, 1)
		}
		localStarted := time.Now()
		out, err := root.translateChatWithSplit(ctx, "local", proc.target+"/v1/chat/completions", "", proc.modelID, modelName, seg.Source, tgtLang, trace)
		if err != nil && err.Error() == "engine_inference_failed" {
			// The runtime restarts its engine after an internal fault and fails everything in flight; one retry rides that out.
			select {
			case <-time.After(localRetryDelay):
			case <-ctx.Done():
				return "", "", errors.New("cancelled")
			}
			slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.segment", "outcome", "retry", "index", seg.Index, "channel", "local", "route_id", "local", "error", "engine_inference_failed", "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
			if segStat != nil {
				segStat.req("local", modelName, 1)
			}
			localStarted = time.Now()
			out, err = root.translateChatWithSplit(ctx, "local", proc.target+"/v1/chat/completions", "", proc.modelID, modelName, seg.Source, tgtLang, trace)
		}
		if err == nil {
			br.recordSuccessLatency("local", time.Since(localStarted))
		}
		return out, modelName, err
	}

	executeGroupFrom := func(ctx context.Context, g *segGroup, startRouteIdx, prio int, place **priorityWaiter, rw *routeWaiter, segStat *segmentStatTracker, matchedGlossary []store.GlossaryEntry, segSuffix string, initErr error, initChannel, initRouteID, initModel, initFallback string) streamTranslateResult {
		seg := g.leader
		res := streamTranslateResult{fallbackReason: initFallback}
		bestErr := initErr
		bestChannel := initChannel
		bestRouteID := initRouteID
		bestModel := initModel
		triedFastlaneIdx := -1
		recordCandidate := func(ch, routeID, model string, err error) {
			if err == nil {
				return
			}
			if routeErrorPriority(err) > routeErrorPriority(bestErr) {
				bestErr = err
				bestChannel = ch
				bestRouteID = routeID
				bestModel = model
			}
		}

		// Cold-start viewport fast path: while local (first route) is loading, viewport segments (priority 0) try next available cloud route first.
		if startRouteIdx == 0 && localIsFirst && cfg.ColdStartFastlane && prio == 0 && firstCloudIdx >= 0 {
			localCurrentlyReady := isLocalImmediatelyReady
			if !localCurrentlyReady {
				if ch := getLocalReadyCh(); ch != nil {
					select {
					case <-ch:
						localCurrentlyReady = getLocalErr() == nil
					default:
					}
				}
			}
			if !localCurrentlyReady {
				for ci := firstCloudIdx; ci < len(routes); ci++ {
					rt := routes[ci]
					if rt.kind == "local" {
						continue
					}
					cTr, cDetected, cErr := runCloudRoute(ctx, rt, seg, prio, rw, matchedGlossary, segStat)
					if cErr == nil {
						segStat.ok(rt.id, rt.model)
						if rt.kind != "deepl" && len(matchedGlossary) > 0 {
							if missed := countGlossaryMisses(cTr, matchedGlossary); missed > 0 {
								segStat.termMissed(rt.id, rt.model, missed)
							}
						}
						scopeUsed := rt.scope
						if rt.kind != "deepl" && segSuffix != "" {
							scopeUsed = rt.scope + segSuffix
						}
						res = streamTranslateResult{
							tr:                 cTr,
							channel:            "cloud",
							routeID:            rt.id,
							modelName:          rt.model,
							scopeUsed:          scopeUsed,
							detectedSourceLang: cDetected,
							fallbackReason:     "cold_start_viewport",
						}
						return res
					}
					segStat.fail(rt.id, rt.model, cErr)
					triedFastlaneIdx = ci
					recordCandidate("cloud", rt.id, rt.model, cErr)
					if cErr.Error() != "route_unavailable" {
						break
					}
				}
			}
		}

		for ri := startRouteIdx; ri < len(routes); ri++ {
			rt := routes[ri]
			if ctx.Err() != nil {
				res.err = errors.New("cancelled")
				res.channel = bestChannel
				res.routeID = bestRouteID
				return res
			}
			if ri == triedFastlaneIdx {
				continue
			}
			if rt.kind == "local" {
				lTr, _, lErr := runLocal(ctx, seg, place, rw, segStat)
				if lErr == nil {
					segStat.ok("local", rt.model)
					res = streamTranslateResult{
						tr:             lTr,
						channel:        "local",
						routeID:        "local",
						modelName:      rt.model,
						scopeUsed:      rt.scope,
						fallbackReason: res.fallbackReason,
					}
					return res
				}
				segStat.fail("local", rt.model, lErr)
				if res.fallbackReason == "" && ri == 0 {
					res.fallbackReason = lErr.Error()
				}
				recordCandidate("local", "local", rt.model, lErr)
				continue
			}
			cTr, cDetected, cErr := runCloudRoute(ctx, rt, seg, prio, rw, matchedGlossary, segStat)
			if cErr == nil {
				segStat.ok(rt.id, rt.model)
				if rt.kind != "deepl" && len(matchedGlossary) > 0 {
					if missed := countGlossaryMisses(cTr, matchedGlossary); missed > 0 {
						segStat.termMissed(rt.id, rt.model, missed)
					}
				}
				scopeUsed := rt.scope
				if rt.kind != "deepl" && segSuffix != "" {
					scopeUsed = rt.scope + segSuffix
				}
				res = streamTranslateResult{
					tr:                 cTr,
					channel:            "cloud",
					routeID:            rt.id,
					modelName:          rt.model,
					scopeUsed:          scopeUsed,
					detectedSourceLang: cDetected,
					fallbackReason:     res.fallbackReason,
				}
				return res
			}
			segStat.fail(rt.id, rt.model, cErr)
			if res.fallbackReason == "" && ri == 0 {
				res.fallbackReason = cErr.Error()
			}
			recordCandidate("cloud", rt.id, rt.model, cErr)
		}
		if bestErr == nil {
			bestErr = errors.New("no_available_route")
		}
		segStat.giveUp(bestRouteID, bestModel, bestErr)
		res.err = bestErr
		res.channel = bestChannel
		res.routeID = bestRouteID
		res.retryAfterSecs = routeRetryAfterSeconds(root, bestRouteID, res.err)
		return res
	}

	executeGroup := func(ctx context.Context, g *segGroup, place **priorityWaiter, rw *routeWaiter) streamTranslateResult {
		segStat := root.newSegmentStat(r, g.leader.Source, len(g.members))
		meta := metaByIndex[g.leader.Index]
		return executeGroupFrom(ctx, g, 0, g.leader.Priority, place, rw, segStat, meta.glossaryMatches, meta.glossaryDigest, nil, "", "", "", "")
	}

	inflightTbl := getAppInflight(root)
	finishInflight := func(flightKey string, call *inflightTranslation, res streamTranslateResult) {
		call.result = res
		inflightTbl.mu.Lock()
		if inflightTbl.calls[flightKey] == call {
			delete(inflightTbl.calls, flightKey)
			inflightTbl.mu.Unlock()
			root.markLiveDirty()
		} else {
			inflightTbl.mu.Unlock()
		}
		close(call.done)
	}

	emitGroupResult := func(g *segGroup, res streamTranslateResult) {
		if streamCtx.Err() != nil {
			return
		}
		if res.err == nil && res.tr != "" {
			if st != nil && res.scopeUsed != "" {
				_ = st.EnqueueModelCache([]store.ModelCacheEntry{{
					Source:      g.leader.Source,
					Translation: res.tr,
					SourceLang:  srcLang,
					TargetLang:  tgtLang,
					Channel:     res.channel,
					Scope:       res.scopeUsed,
				}})
			}
			countMu.Lock()
			completedCount += len(g.members)
			if detectedSourceLang == "" && res.detectedSourceLang != "" {
				detectedSourceLang = res.detectedSourceLang
			}
			countMu.Unlock()
			for _, m := range g.members {
				ev := map[string]any{
					"type":        "segment",
					"index":       m.Index,
					"translation": res.tr,
					"channel":     res.channel,
					"route_id":    res.routeID,
					"model":       res.modelName,
				}
				if res.detectedSourceLang != "" {
					ev["detected_source_lang"] = res.detectedSourceLang
				}
				if res.fallbackReason != "" {
					ev["fallback_reason"] = res.fallbackReason
				}
				_ = sendEvent(ev)
			}
			return
		}
		errCode := "translation_failed"
		if res.err != nil {
			errCode = res.err.Error()
		}
		countMu.Lock()
		failedCount += len(g.members)
		countMu.Unlock()
		for _, m := range g.members {
			slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.segment", "outcome", "failed", "index", m.Index, "channel", res.channel, "route_id", res.routeID, "error", errCode, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
			ev := map[string]any{
				"type":  "segment",
				"index": m.Index,
				"error": errCode,
			}
			if res.routeID != "" {
				ev["route_id"] = res.routeID
			}
			if res.retryAfterSecs > 0 {
				ev["retry_after_seconds"] = res.retryAfterSecs
			}
			_ = sendEvent(ev)
		}
	}

	var wg sync.WaitGroup
	var cancelledByPreempt atomic.Bool

	// Wait on an inflight translation on behalf of this stream and emit the result or detach on disconnect.
	waitInflightAndEmit := func(g *segGroup, flightKey string, call *inflightTranslation) {
		var res streamTranslateResult
		select {
		case <-call.done:
			res = call.result
		case <-streamCtx.Done():
			select {
			case <-preemptCh:
				cancelledByPreempt.Store(true)
			default:
			}
			// Same lock order as the join path (table -> call): once the last waiter leaves,
			// the call is unlinked before cancel so no new waiter can attach to a cancelled flight.
			inflightTbl.mu.Lock()
			call.mu.Lock()
			call.waiters--
			lastWaiter := call.waiters == 0
			wasCoalesced := call.waiters >= 1
			call.mu.Unlock()
			deleted := false
			if lastWaiter && inflightTbl.calls[flightKey] == call {
				delete(inflightTbl.calls, flightKey)
				deleted = true
			}
			inflightTbl.mu.Unlock()
			if deleted || wasCoalesced {
				root.markLiveDirty()
			}
			if lastWaiter {
				call.cancel()
			}
			return
		}
		emitGroupResult(g, res)
	}

	batchRouteIdx := -1
	for rIdx, rt := range routes {
		if br.isRouteAvailableNow(rt.id) {
			batchRouteIdx = rIdx
			break
		}
	}
	firstRouteBatchable := batchRouteIdx >= 0 && canBatchCloudRoute(routes[batchRouteIdx]) && !coldViewportCloud
	if firstRouteBatchable {
		rt := routes[batchRouteIdx]
		type groupFlight struct {
			idx          int
			flightKey    string
			call         *inflightTranslation
			flightCtx    context.Context
			flightCancel context.CancelFunc
			joined       bool
		}
		flights := make([]groupFlight, len(groups))
		var batchCandidates []int
		for i, g := range groups {
			flightKey := g.key
			inflightTbl.mu.Lock()
			call, exists := inflightTbl.calls[flightKey]
			if exists {
				call.mu.Lock()
				call.waiters++
				call.mu.Unlock()
				inflightTbl.mu.Unlock()
				root.markLiveDirty()
				flights[i] = groupFlight{idx: i, flightKey: flightKey, call: call, joined: true}
			} else {
				flightCtx, flightCancel := context.WithCancel(context.Background())
				call = &inflightTranslation{
					waiters: 1,
					done:    make(chan struct{}),
					cancel:  flightCancel,
				}
				inflightTbl.calls[flightKey] = call
				inflightTbl.mu.Unlock()
				root.markLiveDirty()
				flights[i] = groupFlight{idx: i, flightKey: flightKey, call: call, flightCtx: flightCtx, flightCancel: flightCancel}
				batchCandidates = append(batchCandidates, i)
			}
		}

		planItems := make([]batchPlanItem, len(batchCandidates))
		for k, gi := range batchCandidates {
			planItems[k] = batchPlanItem{
				Priority: groups[gi].leader.Priority,
				Runes:    utf8.RuneCountInString(groups[gi].leader.Source),
			}
		}
		plannedBatches := planCloudBatches(planItems)

		type cloudBatchMember struct {
			gi              int
			g               *segGroup
			rw              *routeWaiter
			flight          groupFlight
			segStat         *segmentStatTracker
			matchedGlossary []store.GlossaryEntry
			segSuffix       string
			detached        bool
			cancelled       bool
			detachedPrio    int
			detachCh        chan struct{}
			doneCh          chan streamTranslateResult
		}
		type cloudBatchJob struct {
			mu         sync.Mutex
			priority   int
			dispatched bool
			sem        *prioritySemaphore
			waiter     *priorityWaiter
			members    []*cloudBatchMember
			cancelCtx  context.CancelFunc
		}
		cancelMember := func(job *cloudBatchJob, m *cloudBatchMember) {
			job.mu.Lock()
			if !m.cancelled && !m.detached {
				m.cancelled = true
				active := 0
				for _, other := range job.members {
					if !other.detached && !other.cancelled {
						active++
					}
				}
				if active == 0 && job.cancelCtx != nil {
					job.cancelCtx()
				}
			}
			job.mu.Unlock()
		}

		var batchJobs []struct {
			job     *cloudBatchJob
			ctx     context.Context
			chLim   *cloudChannelLimiter
			isProbe bool
		}
		var singleLeaders []groupFlight

		for _, pb := range plannedBatches {
			if len(pb) == 1 {
				singleLeaders = append(singleLeaders, flights[batchCandidates[pb[0]]])
				continue
			}
			ok, isProbe := br.allowOrWaitProbe(streamCtx, rt.id)
			if !ok {
				for _, k := range pb {
					singleLeaders = append(singleLeaders, flights[batchCandidates[k]])
				}
				continue
			}
			chLim := root.ensureChannelLimiter(rt.id)
			batchCtx, batchCancel := context.WithCancel(context.Background())
			prio := groups[batchCandidates[pb[0]]].leader.Priority
			waiter := chLim.sem.reserve(prio)
			job := &cloudBatchJob{
				priority:  prio,
				sem:       chLim.sem,
				waiter:    waiter,
				members:   make([]*cloudBatchMember, len(pb)),
				cancelCtx: batchCancel,
			}
			for j, k := range pb {
				gi := batchCandidates[k]
				g := groups[gi]
				meta := metaByIndex[g.leader.Index]
				m := &cloudBatchMember{
					gi:              gi,
					g:               g,
					rw:              routeWaiters[gi],
					flight:          flights[gi],
					segStat:         root.newSegmentStat(r, g.leader.Source, len(g.members)),
					matchedGlossary: meta.glossaryMatches,
					segSuffix:       meta.glossaryDigest,
					detachCh:        make(chan struct{}),
					doneCh:          make(chan streamTranslateResult, 1),
				}
				job.members[j] = m
			}
			for _, m := range job.members {
				m := m
				m.rw.setCallback(func(newPrio int) bool {
					job.mu.Lock()
					if job.dispatched || m.detached || m.cancelled || newPrio >= job.priority {
						job.mu.Unlock()
						return false
					}
					active := 0
					for _, other := range job.members {
						if !other.detached && !other.cancelled {
							active++
						}
					}
					if active == 1 {
						job.priority = newPrio
						sem := job.sem
						w := job.waiter
						job.mu.Unlock()
						if sem != nil && w != nil {
							return sem.reprioritize(w, newPrio)
						}
						return false
					}
					m.detached = true
					m.detachedPrio = newPrio
					close(m.detachCh)
					job.mu.Unlock()
					return true
				})
			}
			batchJobs = append(batchJobs, struct {
				job     *cloudBatchJob
				ctx     context.Context
				chLim   *cloudChannelLimiter
				isProbe bool
			}{job: job, ctx: batchCtx, chLim: chLim, isProbe: isProbe})
		}

		// Register /api/v1/translate/priority waiters AFTER batch slots and callbacks are live.
		registerStreamPlaces()

		// Spawn batch coordinators and per-member leader goroutines.
		for _, bj := range batchJobs {
			bj := bj
			job := bj.job
			chSem := bj.chLim.sem
			for _, m := range job.members {
				m := m
				flightWG.Add(1)
				go func() {
					defer flightWG.Done()
					defer m.flight.flightCancel()
					var res streamTranslateResult
					select {
					case <-m.detachCh:
						res = executeGroupFrom(m.flight.flightCtx, m.g, 0, m.detachedPrio, &places[m.gi], m.rw, m.segStat, m.matchedGlossary, m.segSuffix, nil, "", "", "", "")
					case res = <-m.doneCh:
						if res.err != nil && m.flight.flightCtx.Err() == nil {
							if batchRouteIdx+1 < len(routes) {
								res = executeGroupFrom(m.flight.flightCtx, m.g, batchRouteIdx+1, m.g.leader.Priority, &places[m.gi], m.rw, m.segStat, m.matchedGlossary, m.segSuffix, res.err, res.channel, res.routeID, rt.model, res.err.Error())
							} else {
								m.segStat.giveUp(res.routeID, rt.model, res.err)
							}
						}
					case <-m.flight.flightCtx.Done():
						cancelMember(job, m)
						res = streamTranslateResult{err: errors.New("cancelled"), channel: "cloud", routeID: rt.id}
					}
					finishInflight(m.flight.flightKey, m.flight.call, res)
				}()
			}

			flightWG.Add(1)
			go func() {
				defer flightWG.Done()
				defer job.cancelCtx()
				if err := chSem.wait(bj.ctx, job.waiter); err != nil {
					if bj.isProbe {
						br.releaseProbe(rt.id)
					}
					job.mu.Lock()
					job.dispatched = true
					job.sem = nil
					job.waiter = nil
					var remaining []*cloudBatchMember
					for _, m := range job.members {
						if !m.detached && !m.cancelled {
							m.rw.set(nil, nil)
							remaining = append(remaining, m)
						}
					}
					job.mu.Unlock()
					for _, m := range remaining {
						m.doneCh <- streamTranslateResult{err: errors.New("cancelled"), channel: "cloud", routeID: rt.id}
					}
					return
				}

				job.mu.Lock()
				job.dispatched = true
				job.sem = nil
				job.waiter = nil
				var active []*cloudBatchMember
				for _, m := range job.members {
					if !m.detached && !m.cancelled {
						m.rw.set(nil, nil)
						active = append(active, m)
					}
				}
				job.mu.Unlock()

				if len(active) == 0 {
					if bj.isProbe {
						br.releaseProbe(rt.id)
					}
					chSem.release()
					return
				}

				if len(active) == 1 {
					m := active[0]
					callStarted := time.Now()
					tr, _, detectedLang, callsMade, err := root.translateViaChannelWithGlossaryCalls(bj.ctx, rt.channel, "", m.g.leader.Source, tgtLang, trace, m.matchedGlossary)
					callElapsed := time.Since(callStarted)
					if callsMade > 0 {
						m.segStat.req(rt.id, rt.model, callsMade)
					}
					if err != nil {
						if isPermanentRouteError(err) {
							br.recordPermanentDetail(rt.id, err.Error(), routeErrorDetail(err, rt.channel.APIKey))
						} else if isTransientRouteError(err) {
							br.recordTransientDetail(rt.id, err.Error(), routeErrorDetail(err, rt.channel.APIKey), routeErrorRetryAfter(err))
							if isAdaptiveBackoffError(err) && bj.chLim.recordBackoff(br.cooldownUntil(rt.id)) {
								root.notifyEventSubscribers()
							}
						} else if bj.isProbe {
							br.releaseProbe(rt.id)
						}
						chSem.release()
						m.segStat.fail(rt.id, rt.model, err)
						m.doneCh <- streamTranslateResult{err: err, channel: "cloud", routeID: rt.id, retryAfterSecs: routeRetryAfterSeconds(root, rt.id, err)}
						return
					}
					br.recordSuccessLatency(rt.id, callElapsed)
					if bj.chLim.recordSuccess() {
						root.notifyEventSubscribers()
					}
					chSem.release()
					m.segStat.ok(rt.id, rt.model)
					if len(m.matchedGlossary) > 0 {
						if missed := countGlossaryMisses(tr, m.matchedGlossary); missed > 0 {
							m.segStat.termMissed(rt.id, rt.model, missed)
						}
					}
					scopeUsed := rt.scope
					if m.segSuffix != "" {
						scopeUsed = rt.scope + m.segSuffix
					}
					m.doneCh <- streamTranslateResult{
						tr:                 tr,
						channel:            "cloud",
						routeID:            rt.id,
						modelName:          rt.model,
						scopeUsed:          scopeUsed,
						detectedSourceLang: detectedLang,
					}
					return
				}

				sources := make([]string, len(active))
				glossaryLists := make([][]store.GlossaryEntry, len(active))
				for k, m := range active {
					sources[k] = m.g.leader.Source
					glossaryLists[k] = m.matchedGlossary
				}
				batchStarted := time.Now()
				bRes := root.translateCloudBatchOpts(bj.ctx, rt.channel, "", sources, tgtLang, trace, glossaryLists, true, true)
				batchElapsed := time.Since(batchStarted)
				active[0].segStat.req(rt.id, rt.model, bRes.calls)
				if bRes.err != nil {
					if isPermanentRouteError(bRes.err) {
						br.recordPermanentDetail(rt.id, bRes.err.Error(), routeErrorDetail(bRes.err, rt.channel.APIKey))
					} else if isTransientRouteError(bRes.err) {
						br.recordTransientDetail(rt.id, bRes.err.Error(), routeErrorDetail(bRes.err, rt.channel.APIKey), routeErrorRetryAfter(bRes.err))
						if isAdaptiveBackoffError(bRes.err) && bj.chLim.recordBackoff(br.cooldownUntil(rt.id)) {
							root.notifyEventSubscribers()
						}
					} else if bj.isProbe {
						br.releaseProbe(rt.id)
					}
					chSem.release()
					ra := routeRetryAfterSeconds(root, rt.id, bRes.err)
					for _, m := range active {
						m.segStat.fail(rt.id, rt.model, bRes.err)
						m.doneCh <- streamTranslateResult{err: bRes.err, channel: "cloud", routeID: rt.id, retryAfterSecs: ra}
					}
					return
				}

				if bRes.parsed.wholeFailed {
					if bj.isProbe {
						br.releaseProbe(rt.id)
					}
					chSem.release()
				} else {
					validCount := 0
					for k := range active {
						if bRes.parsed.valid[k] {
							validCount++
						}
					}
					br.recordSuccessLatency(rt.id, batchElapsed)
					if bj.chLim.recordSuccessWeight(validCount) {
						root.notifyEventSubscribers()
					}
					// Release the batch semaphore slot BEFORE launching single-segment retries to avoid deadlock when limit == 1.
					chSem.release()
				}

				sendSingleRetryResult := func(m *cloudBatchMember) error {
					cTr, cDetected, cErr := runCloudRoute(m.flight.flightCtx, rt, m.g.leader, m.g.leader.Priority, m.rw, m.matchedGlossary, m.segStat)
					if cErr == nil {
						m.segStat.ok(rt.id, rt.model)
						if len(m.matchedGlossary) > 0 {
							if missed := countGlossaryMisses(cTr, m.matchedGlossary); missed > 0 {
								m.segStat.termMissed(rt.id, rt.model, missed)
							}
						}
						scopeUsed := rt.scope
						if m.segSuffix != "" {
							scopeUsed = rt.scope + m.segSuffix
						}
						m.doneCh <- streamTranslateResult{
							tr:                 cTr,
							channel:            "cloud",
							routeID:            rt.id,
							modelName:          rt.model,
							scopeUsed:          scopeUsed,
							detectedSourceLang: cDetected,
						}
						return nil
					}
					m.segStat.fail(rt.id, rt.model, cErr)
					m.doneCh <- streamTranslateResult{err: cErr, channel: "cloud", routeID: rt.id, retryAfterSecs: routeRetryAfterSeconds(root, rt.id, cErr)}
					return cErr
				}

				if bRes.parsed.wholeFailed && bj.isProbe {
					// Avoid spawning N concurrent retries against a half-open route that just failed its batch probe:
					// retry serially and short-circuit remaining members to fallback routes on the first failure.
					var retryMembers []*cloudBatchMember
					for k, m := range active {
						if !bRes.parsed.valid[k] {
							slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.batch_segment_retry", "outcome", "retry", "route_id", rt.id, "index", m.g.leader.Index, "reason", bRes.parsed.reasons[k], "serialProbeFallback", true, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
							retryMembers = append(retryMembers, m)
						}
					}
					if len(retryMembers) > 0 {
						flightWG.Add(1)
						go func() {
							defer flightWG.Done()
							var firstErr error
							var ra int
							for idx, m := range retryMembers {
								if firstErr != nil {
									m.segStat.fail(rt.id, rt.model, firstErr)
									m.doneCh <- streamTranslateResult{err: firstErr, channel: "cloud", routeID: rt.id, retryAfterSecs: ra}
									continue
								}
								if err := sendSingleRetryResult(m); err != nil {
									firstErr = err
									ra = routeRetryAfterSeconds(root, rt.id, err)
									if idx+1 < len(retryMembers) {
										slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.batch_probe_short_circuit", "outcome", "fallback", "route_id", rt.id, "remaining", len(retryMembers)-idx-1, "error", err.Error(), "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
									}
								}
							}
						}()
					}
					return
				}

				for k, m := range active {
					if bRes.parsed.valid[k] {
						tr := bRes.parsed.translations[k]
						m.segStat.ok(rt.id, rt.model)
						if len(m.matchedGlossary) > 0 {
							if missed := countGlossaryMisses(tr, m.matchedGlossary); missed > 0 {
								m.segStat.termMissed(rt.id, rt.model, missed)
							}
						}
						scopeUsed := rt.scope
						if m.segSuffix != "" {
							scopeUsed = rt.scope + m.segSuffix
						}
						m.doneCh <- streamTranslateResult{
							tr:        tr,
							channel:   "cloud",
							routeID:   rt.id,
							modelName: rt.model,
							scopeUsed: scopeUsed,
						}
						continue
					}
					// Only failed segments retry on the single-segment path (including H1 strict retry).
					slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.batch_segment_retry", "outcome", "retry", "route_id", rt.id, "index", m.g.leader.Index, "reason", bRes.parsed.reasons[k], "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
					m := m
					flightWG.Add(1)
					go func() {
						defer flightWG.Done()
						_ = sendSingleRetryResult(m)
					}()
				}
			}()
		}

		for _, sl := range singleLeaders {
			sl := sl
			g := groups[sl.idx]
			place := places[sl.idx]
			rw := routeWaiters[sl.idx]
			flightWG.Add(1)
			go func() {
				defer flightWG.Done()
				defer sl.flightCancel()
				res := executeGroup(sl.flightCtx, g, &place, rw)
				if place != nil && localSem != nil {
					localSem.cancel(place)
				}
				finishInflight(sl.flightKey, sl.call, res)
			}()
		}

		for i, g := range groups {
			g := g
			fl := flights[i]
			wg.Add(1)
			go func() {
				defer wg.Done()
				if streamCtx.Err() != nil {
					inflightTbl.mu.Lock()
					fl.call.mu.Lock()
					fl.call.waiters--
					lastWaiter := fl.call.waiters == 0
					wasCoalesced := fl.call.waiters >= 1
					fl.call.mu.Unlock()
					deleted := false
					if lastWaiter && inflightTbl.calls[fl.flightKey] == fl.call {
						delete(inflightTbl.calls, fl.flightKey)
						deleted = true
					}
					inflightTbl.mu.Unlock()
					if deleted || wasCoalesced {
						root.markLiveDirty()
					}
					if lastWaiter {
						fl.call.cancel()
					}
					return
				}
				waitInflightAndEmit(g, fl.flightKey, fl.call)
			}()
		}
	} else {
		registerStreamPlaces()
		for i, g := range groups {
			g := g
			place := places[i]
			rw := routeWaiters[i]
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer func() {
					if place != nil && localSem != nil {
						localSem.cancel(place)
					}
				}()
				if streamCtx.Err() != nil {
					return
				}

				flightKey := g.key
				if coldViewportCloud && g.leader.Priority == 0 {
					flightKey += "\x00fast"
				}

				inflightTbl.mu.Lock()
				call, exists := inflightTbl.calls[flightKey]
				if exists {
					call.mu.Lock()
					call.waiters++
					call.mu.Unlock()
					inflightTbl.mu.Unlock()
					root.markLiveDirty()
					// Release our unused pre-reserved local slot while waiting on the in-flight leader.
					if place != nil && localSem != nil {
						localSem.cancel(place)
						place = nil
					}
				} else {
					flightCtx, flightCancel := context.WithCancel(context.Background())
					call = &inflightTranslation{
						waiters: 1,
						done:    make(chan struct{}),
						cancel:  flightCancel,
					}
					inflightTbl.calls[flightKey] = call
					inflightTbl.mu.Unlock()
					root.markLiveDirty()

					leaderPlace := place
					place = nil
					flightWG.Add(1)
					go func() {
						defer flightWG.Done()
						defer flightCancel()
						res := executeGroup(flightCtx, g, &leaderPlace, rw)
						if leaderPlace != nil && localSem != nil {
							localSem.cancel(leaderPlace)
						}
						finishInflight(flightKey, call, res)
					}()
				}

				waitInflightAndEmit(g, flightKey, call)
			}()
		}
	}

	wg.Wait()
	if streamCtx.Err() != nil {
		select {
		case <-preemptCh:
			cancelledByPreempt.Store(true)
		default:
		}
		if cancelledByPreempt.Load() {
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
		"completed", completedCount,
		"failed", failedCount,
		"firstEventMs", firstEventMs.Load(),
		"durationMs", time.Since(started).Milliseconds(),
		"code.file.path", "internal/app/translate_stream.go",
		"code.function.name", "translateStream",
	)
	doneEv := map[string]any{
		"type":      "done",
		"completed": completedCount,
		"failed":    failedCount,
	}
	if detectedSourceLang != "" {
		doneEv["detected_source_lang"] = detectedSourceLang
	}
	_ = sendEvent(doneEv)
	return ""
}
