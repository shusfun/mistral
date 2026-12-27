package app

import (
	"container/heap"
	"context"
	"sync"
	"time"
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
