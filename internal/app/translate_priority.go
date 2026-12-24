package app

import (
	"container/heap"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync"
)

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

func (s *prioritySemaphore) wait(ctx interface {
	Done() <-chan struct{}
	Err() error
}, w *priorityWaiter, limit int) error {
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
	slog.Info("translation.stage", "traceId", traceRoot(r.Header.Get("traceparent")), "phase", "translate.priority", "outcome", "success", "items", len(req.Updates), "updated", updated, "code.file.path", "internal/app/translate_priority.go", "code.function.name", "translatePriority")
	writeJSON(w, 200, map[string]any{"updated": updated})
}
