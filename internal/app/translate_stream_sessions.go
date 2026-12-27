package app

import (
	"context"
	"sync"
	"time"
)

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
