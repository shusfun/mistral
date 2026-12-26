package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

func (a *App) subscribeSSE(isAdmin bool) (*sseSubscriber, func()) {
	return a.subscribeSSERaw(isAdmin, false, "")
}
func (a *App) subscribeSSEWithGrant(isAdmin bool, grantID string) (*sseSubscriber, func()) {
	return a.subscribeSSERaw(isAdmin, false, grantID)
}
func (a *App) subscribeSSERaw(isAdmin, inProcess bool, grantID string) (*sseSubscriber, func()) {
	root := a.root()
	h := a.ensureSSEHub()
	sub := newSSESubscriber(isAdmin, inProcess, grantID)

	var initStatusData, initStatusFrame []byte
	var initLiveData, initLiveFrame []byte
	var startLoop bool
	var statusGen uint64

	h.mu.Lock()
	var needStatus bool
	if isAdmin {
		needStatus = h.lastStatusAdminFrame == nil || h.statusAdminDirty
		statusGen = h.statusAdminGen
	} else {
		needStatus = h.lastStatusClientFrame == nil || h.statusClientDirty
		statusGen = h.statusClientGen
	}
	needLive := isAdmin && (h.lastLiveFrame == nil || h.liveDirty)
	if !needStatus {
		if isAdmin {
			initStatusData = h.lastStatusAdminData
			initStatusFrame = h.lastStatusAdminFrame
		} else {
			initStatusData = h.lastStatusClientData
			initStatusFrame = h.lastStatusClientFrame
		}
	}
	if isAdmin && !needLive {
		initLiveData = h.lastLiveData
		initLiveFrame = h.lastLiveFrame
	}
	h.subs[sub] = struct{}{}
	if !h.running {
		h.running = true
		startLoop = true
	}
	h.mu.Unlock()

	if needStatus {
		data := a.buildSSEStatusData(isAdmin)
		h.statusMarshalCount.Add(1)
		frame := makeSSEFrame("status", data)
		h.mu.Lock()
		if isAdmin {
			h.lastStatusAdminData = data
			h.lastStatusAdminFrame = frame
			if h.statusAdminGen == statusGen {
				h.statusAdminDirty = false
			}
		} else {
			h.lastStatusClientData = data
			h.lastStatusClientFrame = frame
			if h.statusClientGen == statusGen {
				h.statusClientDirty = false
			}
		}
		h.mu.Unlock()
		initStatusData = data
		initStatusFrame = frame
	}
	if isAdmin && needLive {
		data, _ := json.Marshal(root.buildLiveSnapshot(time.Now().UTC()))
		h.liveMarshalCount.Add(1)
		frame := makeSSEFrame("live", data)
		h.mu.Lock()
		h.lastLiveData = data
		h.lastLiveFrame = frame
		h.lastLiveSentAt = time.Now()
		h.liveDirty = false
		h.liveUrgent = false
		h.mu.Unlock()
		initLiveData = data
		initLiveFrame = frame
	}

	if inProcess {
		sub.enqueueStatus(initStatusData)
		if isAdmin && initLiveData != nil {
			sub.enqueueLive(initLiveData)
		}
	} else {
		sub.enqueueStatus(initStatusFrame)
		if isAdmin && initLiveFrame != nil {
			sub.enqueueLive(initLiveFrame)
		}
	}

	if startLoop {
		go a.runSSEHub(h)
	} else {
		h.wake()
	}

	unsub := func() {
		sub.close()
		h.mu.Lock()
		delete(h.subs, sub)
		h.mu.Unlock()
		h.wake()
	}
	return sub, unsub
}

// SubscribeDesktopEvents attaches an in-process admin subscriber to sseHub and
// delivers pure JSON payloads for "status" and "live" events via onEvent.
// Callers must NOT invoke the returned cancel function synchronously from inside onEvent.
func (a *App) SubscribeDesktopEvents(onEvent func(event string, payload []byte)) func() {
	if onEvent == nil {
		return func() {}
	}
	root := a.root()
	sub, baseUnsub := a.subscribeSSERaw(true, true, "")
	var cancelled atomic.Bool
	var once sync.Once
	done := make(chan struct{})

	go func() {
		defer close(done)
		deliver := func() bool {
			statusData, liveData, _, closed := sub.drain()
			if closed || cancelled.Load() {
				return false
			}
			if statusData != nil {
				onEvent("status", statusData)
			}
			if liveData != nil && !cancelled.Load() {
				onEvent("live", liveData)
			}
			return !cancelled.Load()
		}
		if !deliver() {
			return
		}
		for {
			select {
			case <-root.closed:
				return
			case <-sub.notify:
				if !deliver() {
					return
				}
			}
		}
	}()

	return func() {
		once.Do(func() {
			cancelled.Store(true)
			baseUnsub()
		})
		<-done
	}
}

func stopAndDrainTimer(t *time.Timer) {
	if t == nil {
		return
	}
	if !t.Stop() {
		select {
		case <-t.C:
		default:
		}
	}
}

func (a *App) runSSEHub(h *sseHub) {
	root := a.root()
	var edgeTimer *time.Timer
	var liveTimer *time.Timer
	pingTimer := time.NewTimer(ssePingInterval)
	defer func() {
		stopAndDrainTimer(edgeTimer)
		stopAndDrainTimer(liveTimer)
		stopAndDrainTimer(pingTimer)
		h.mu.Lock()
		h.running = false
		h.mu.Unlock()
	}()

	for {
		now := time.Now().UTC()

		h.mu.Lock()
		if len(h.subs) == 0 {
			h.mu.Unlock()
			return
		}
		var needAdmin, needClient bool
		for sub := range h.subs {
			if sub.isAdmin {
				needAdmin = true
			} else {
				needClient = true
			}
		}
		doStatusAdmin := h.statusAdminDirty && needAdmin
		doStatusClient := h.statusClientDirty && needClient
		doLive := h.liveDirty && needAdmin
		liveUrgent := h.liveUrgent
		lastLive := h.lastLiveSentAt
		if doStatusAdmin {
			h.statusAdminDirty = false
		}
		if doStatusClient {
			h.statusClientDirty = false
		}
		h.mu.Unlock()

		broadcasted := false

		if doStatusAdmin {
			data := a.buildSSEStatusData(true)
			h.statusMarshalCount.Add(1)
			h.mu.Lock()
			changed := !bytes.Equal(data, h.lastStatusAdminData)
			var frame []byte
			if changed {
				frame = makeSSEFrame("status", data)
				h.lastStatusAdminData = data
				h.lastStatusAdminFrame = frame
			}
			var targets []*sseSubscriber
			if changed {
				for sub := range h.subs {
					if sub.isAdmin {
						targets = append(targets, sub)
					}
				}
			}
			h.mu.Unlock()
			for _, sub := range targets {
				if sub.inProcess {
					sub.enqueueStatus(data)
				} else {
					sub.enqueueStatus(frame)
				}
			}
			if len(targets) > 0 {
				broadcasted = true
			}
		}
		if doStatusClient {
			data := a.buildSSEStatusData(false)
			h.statusMarshalCount.Add(1)
			h.mu.Lock()
			changed := !bytes.Equal(data, h.lastStatusClientData)
			var frame []byte
			if changed {
				frame = makeSSEFrame("status", data)
				h.lastStatusClientData = data
				h.lastStatusClientFrame = frame
			}
			var targets []*sseSubscriber
			if changed {
				for sub := range h.subs {
					if !sub.isAdmin {
						targets = append(targets, sub)
					}
				}
			}
			h.mu.Unlock()
			for _, sub := range targets {
				if sub.inProcess {
					sub.enqueueStatus(data)
				} else {
					sub.enqueueStatus(frame)
				}
			}
			if len(targets) > 0 {
				broadcasted = true
			}
		}

		// Live snapshot push: urgent bypasses throttle; otherwise at most once per liveThrottleInterval with trailing edge.
		stopAndDrainTimer(liveTimer)
		liveTimer = nil
		if doLive {
			elapsed := now.Sub(lastLive)
			if liveUrgent || lastLive.IsZero() || elapsed >= liveThrottleInterval {
				h.mu.Lock()
				h.liveDirty = false
				h.liveUrgent = false
				h.mu.Unlock()

				data, _ := json.Marshal(root.buildLiveSnapshot(now))
				h.liveMarshalCount.Add(1)
				h.mu.Lock()
				h.lastLiveSentAt = time.Now()
				changed := !bytes.Equal(data, h.lastLiveData)
				var frame []byte
				var targets []*sseSubscriber
				if changed {
					frame = makeSSEFrame("live", data)
					h.lastLiveData = data
					h.lastLiveFrame = frame
					for sub := range h.subs {
						if sub.isAdmin {
							targets = append(targets, sub)
						}
					}
				}
				h.mu.Unlock()
				for _, sub := range targets {
					if sub.inProcess {
						sub.enqueueLive(data)
					} else {
						sub.enqueueLive(frame)
					}
				}
				if len(targets) > 0 {
					broadcasted = true
				}
			} else {
				wait := liveThrottleInterval - elapsed
				if wait < time.Millisecond {
					wait = time.Millisecond
				}
				liveTimer = time.NewTimer(wait)
			}
		}

		if broadcasted {
			stopAndDrainTimer(pingTimer)
			pingTimer.Reset(ssePingInterval)
		}

		// Arm single-shot timer ONLY for the nearest future time edge; none when no pending edge.
		stopAndDrainTimer(edgeTimer)
		edgeTimer = nil
		var edgeCh <-chan time.Time
		if edgeAt, hasEdge := a.nextSSEEdge(time.Now().UTC()); hasEdge {
			d := time.Until(edgeAt)
			if d < time.Millisecond {
				d = time.Millisecond
			}
			edgeTimer = time.NewTimer(d)
			edgeCh = edgeTimer.C
		}

		var liveCh <-chan time.Time
		if liveTimer != nil {
			liveCh = liveTimer.C
		}

		select {
		case <-root.closed:
			return
		case <-h.wakeCh:
		case <-liveCh:
		case <-edgeCh:
			h.mu.Lock()
			h.statusAdminDirty = true
			h.statusClientDirty = true
			h.statusAdminGen++
			h.statusClientGen++
			h.liveDirty = true
			h.liveUrgent = true
			h.mu.Unlock()
		case <-pingTimer.C:
			h.mu.Lock()
			targets := make([]*sseSubscriber, 0, len(h.subs))
			for sub := range h.subs {
				if !sub.inProcess {
					targets = append(targets, sub)
				}
			}
			h.mu.Unlock()
			for _, sub := range targets {
				sub.enqueuePing()
			}
			pingTimer.Reset(ssePingInterval)
		}
	}
}

func (a *App) overviewLiveHandler(w http.ResponseWriter, r *http.Request) {
	if !a.isAdminRequest(r) {
		fail(w, 401, "invalid_token")
		return
	}
	writeJSON(w, 200, a.root().buildLiveSnapshot(time.Now().UTC()))
}
