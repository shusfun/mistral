package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

const (
	liveThrottleInterval = time.Second
	statusCacheTTL       = 60 * time.Second
)

type sseSubscriber struct {
	isAdmin bool
	notify  chan struct{}

	mu            sync.Mutex
	pendingStatus []byte
	pendingLive   []byte
	pendingPing   bool
	closed        bool
}

func newSSESubscriber(isAdmin bool) *sseSubscriber {
	return &sseSubscriber{
		isAdmin: isAdmin,
		notify:  make(chan struct{}, 1),
	}
}

func (s *sseSubscriber) signal() {
	select {
	case s.notify <- struct{}{}:
	default:
	}
}

func (s *sseSubscriber) enqueueStatus(frame []byte) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.pendingStatus = frame
	s.mu.Unlock()
	s.signal()
}

func (s *sseSubscriber) enqueueLive(frame []byte) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.pendingLive = frame
	s.mu.Unlock()
	s.signal()
}

func (s *sseSubscriber) enqueuePing() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.pendingPing = true
	s.mu.Unlock()
	s.signal()
}

func (s *sseSubscriber) drain() (status, live []byte, ping, closed bool) {
	s.mu.Lock()
	status = s.pendingStatus
	live = s.pendingLive
	ping = s.pendingPing
	closed = s.closed
	s.pendingStatus = nil
	s.pendingLive = nil
	s.pendingPing = false
	s.mu.Unlock()
	return status, live, ping, closed
}

func (s *sseSubscriber) close() {
	s.mu.Lock()
	s.closed = true
	s.pendingStatus = nil
	s.pendingLive = nil
	s.pendingPing = false
	s.mu.Unlock()
	s.signal()
}

type sseHub struct {
	mu                     sync.Mutex
	subs                   map[*sseSubscriber]struct{}
	running                bool
	wakeCh                 chan struct{}
	statusDirty            bool
	liveDirty              bool
	liveUrgent             bool
	lastStatusAdminData    []byte
	lastStatusAdminFrame   []byte
	lastStatusClientData   []byte
	lastStatusClientFrame  []byte
	lastLiveData           []byte
	lastLiveFrame          []byte
	lastLiveSentAt         time.Time
	statusMarshalCount     atomic.Int64
	liveMarshalCount       atomic.Int64
}

func newSSEHub() *sseHub {
	return &sseHub{
		subs:   make(map[*sseSubscriber]struct{}),
		wakeCh: make(chan struct{}, 1),
	}
}

func (h *sseHub) wake() {
	select {
	case h.wakeCh <- struct{}{}:
	default:
	}
}

func (a *App) ensureSSEHub() *sseHub {
	root := a.root()
	root.eventsMu.Lock()
	if root.hub == nil {
		root.hub = newSSEHub()
	}
	h := root.hub
	root.eventsMu.Unlock()
	return h
}

func (a *App) markStatusDirty() {
	root := a.root()
	root.eventsMu.Lock()
	h := root.hub
	root.eventsMu.Unlock()
	if h == nil {
		return
	}
	h.mu.Lock()
	h.statusDirty = true
	hasSubs := len(h.subs) > 0
	h.mu.Unlock()
	if hasSubs {
		h.wake()
	}
}

func (a *App) markLiveDirty() {
	root := a.root()
	root.eventsMu.Lock()
	h := root.hub
	root.eventsMu.Unlock()
	if h == nil {
		return
	}
	h.mu.Lock()
	h.liveDirty = true
	hasSubs := len(h.subs) > 0
	h.mu.Unlock()
	if hasSubs {
		h.wake()
	}
}

func (a *App) markLiveDirtyUrgent() {
	root := a.root()
	root.eventsMu.Lock()
	h := root.hub
	root.eventsMu.Unlock()
	if h == nil {
		return
	}
	h.mu.Lock()
	h.liveDirty = true
	h.liveUrgent = true
	hasSubs := len(h.subs) > 0
	h.mu.Unlock()
	if hasSubs {
		h.wake()
	}
}

func (a *App) notifyStatusAndLiveUrgent() {
	root := a.root()
	root.eventsMu.Lock()
	for ch := range root.eventSubs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	h := root.hub
	root.eventsMu.Unlock()
	if h == nil {
		return
	}
	h.mu.Lock()
	h.statusDirty = true
	h.liveDirty = true
	h.liveUrgent = true
	hasSubs := len(h.subs) > 0
	h.mu.Unlock()
	if hasSubs {
		h.wake()
	}
}

func (a *App) buildSSEStatusData(isAdmin bool) []byte {
	root := a.root()
	health := root.routeHealthSnapshot()
	root.mu.Lock()
	views := make([]ChannelView, len(root.config.Channels))
	for i, ch := range root.config.Channels {
		views[i] = channelToView(ch)
	}
	order := append([]string(nil), root.config.RouteOrder...)
	fastlane := root.config.ColdStartFastlane
	fallbackAny := root.config.CacheFallbackAny
	root.mu.Unlock()

	payload := map[string]any{
		"status":              a.stateSnapshot(),
		"operations":          a.operationSnapshot(),
		"deployments":         a.deploymentViews(),
		"extension_version":   root.ExtensionBundleVersion(),
		"extension":           root.extensionStatusSnapshotFor(isAdmin),
		"ocr":                 root.ensureOCRSupervisor().Status(),
		"channels":            views,
		"route_order":         order,
		"cold_start_fastlane": fastlane,
		"cache_fallback_any":  fallbackAny,
		"route_health":        health,
		"primary_route":       root.primaryRouteForRouting("", health),
		"instance":            a.instance(),
		"version":             Version,
	}
	b, _ := json.Marshal(payload)
	return b
}

func makeSSEFrame(event string, data []byte) []byte {
	buf := make([]byte, 0, len(event)+len(data)+16)
	buf = append(buf, "event: "...)
	buf = append(buf, event...)
	buf = append(buf, "\ndata: "...)
	buf = append(buf, data...)
	buf = append(buf, "\n\n"...)
	return buf
}

func (a *App) buildLiveSnapshot(now time.Time) LiveSnapshot {
	root := a.root()
	health := root.routeHealthSnapshot()
	primary := root.primaryRouteForRouting("", health)

	root.mu.Lock()
	grantLabels := make(map[string]string, len(root.config.ClientTokens))
	for _, g := range root.config.ClientTokens {
		if g.Label != "" {
			grantLabels[clientPresenceKey(g.ClientType, g.ClientID)] = g.Label
		}
	}
	stats := root.stats
	st := root.store
	root.mu.Unlock()

	var statsVer uint64
	var win LiveWindow1m
	recent := make([]LiveSegmentEvent, 0)
	if stats != nil {
		statsVer, win, recent = stats.liveSnapshot(now, grantLabels)
	}

	root.curateMu.Lock()
	curateRunning := root.curateRunning
	root.curateMu.Unlock()

	var lookups, hits int64
	if st != nil {
		lookups, hits = st.Counters()
	}

	return LiveSnapshot{
		StatsVersion:   statsVer,
		PrimaryRoute:   primary,
		RouteHealth:    health,
		Window1m:       win,
		RecentSegments: recent,
		CurateRunning:  curateRunning,
		InflightUnique: inflightUniqueCount(root),
		StoreCache: LiveStoreCache{
			Lookups: lookups,
			Hits:    hits,
		},
	}
}

func (a *App) nextSSEEdge(now time.Time) (time.Time, bool) {
	root := a.root()
	var earliest time.Time
	has := false
	consider := func(t time.Time) {
		if t.IsZero() || !now.Before(t) {
			return
		}
		if !has || t.Before(earliest) {
			earliest = t
			has = true
		}
	}

	root.mu.Lock()
	br := root.breakers
	if root.state.State == "cooldown" && root.state.CooldownUntil != nil {
		consider(root.state.CooldownUntil.UTC())
	}
	children := make([]*App, 0, len(root.deployments))
	for _, ch := range root.deployments {
		children = append(children, ch)
	}
	limiters := make([]*cloudChannelLimiter, 0, len(root.channelLimiters))
	for _, lim := range root.channelLimiters {
		limiters = append(limiters, lim)
	}
	for _, g := range root.config.ClientTokens {
		if p := root.clientPresence[clientPresenceKey(g.ClientType, g.ClientID)]; p != nil && !p.lastSeenAt.IsZero() {
			exp := p.lastSeenAt.Add(5 * time.Minute)
			consider(exp)
		}
	}
	root.mu.Unlock()

	for _, ch := range children {
		ch.mu.Lock()
		if ch.state.State == "cooldown" && ch.state.CooldownUntil != nil {
			consider(ch.state.CooldownUntil.UTC())
		}
		ch.mu.Unlock()
	}

	if br != nil {
		if t, ok := br.nextEdge(now); ok {
			consider(t)
		}
	}
	for _, lim := range limiters {
		if t, ok := lim.nextEdge(now); ok {
			consider(t)
		}
	}
	return earliest, has
}

func (a *App) subscribeSSE(isAdmin bool) (*sseSubscriber, func()) {
	root := a.root()
	h := a.ensureSSEHub()
	sub := newSSESubscriber(isAdmin)

	var initStatus []byte
	var initLive []byte
	var startLoop bool

	h.mu.Lock()
	needStatus := (isAdmin && (h.lastStatusAdminFrame == nil || h.statusDirty)) ||
		(!isAdmin && (h.lastStatusClientFrame == nil || h.statusDirty))
	needLive := isAdmin && (h.lastLiveFrame == nil || h.liveDirty)
	if !needStatus {
		if isAdmin {
			initStatus = h.lastStatusAdminFrame
		} else {
			initStatus = h.lastStatusClientFrame
		}
	}
	if isAdmin && !needLive {
		initLive = h.lastLiveFrame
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
		} else {
			h.lastStatusClientData = data
			h.lastStatusClientFrame = frame
		}
		h.statusDirty = false
		h.mu.Unlock()
		initStatus = frame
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
		initLive = frame
	}

	sub.enqueueStatus(initStatus)
	if isAdmin && initLive != nil {
		sub.enqueueLive(initLive)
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
		doStatus := h.statusDirty
		doLive := h.liveDirty && needAdmin
		liveUrgent := h.liveUrgent
		lastLive := h.lastLiveSentAt
		if doStatus {
			h.statusDirty = false
		}
		h.mu.Unlock()

		broadcasted := false

		if doStatus {
			if needAdmin {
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
					sub.enqueueStatus(frame)
				}
				if len(targets) > 0 {
					broadcasted = true
				}
			}
			if needClient {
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
					sub.enqueueStatus(frame)
				}
				if len(targets) > 0 {
					broadcasted = true
				}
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
					sub.enqueueLive(frame)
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
			h.statusDirty = true
			h.liveDirty = true
			h.liveUrgent = true
			h.mu.Unlock()
		case <-pingTimer.C:
			h.mu.Lock()
			targets := make([]*sseSubscriber, 0, len(h.subs))
			for sub := range h.subs {
				targets = append(targets, sub)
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

// --- /api/v1/status caches with TTL + explicit write invalidation ---

func (a *App) cachedTempStorage() TempStorageSummary {
	root := a.root()
	now := time.Now()
	root.statusCacheMu.Lock()
	if root.tempStorageValid && now.Sub(root.tempStorageAt) < statusCacheTTL {
		v := root.tempStorageCache
		root.statusCacheMu.Unlock()
		return v
	}
	root.statusCacheMu.Unlock()

	root.tempScanCount.Add(1)
	v := scanTempStorage(root.dataDir)
	root.statusCacheMu.Lock()
	root.tempStorageCache = v
	root.tempStorageAt = now
	root.tempStorageValid = true
	root.statusCacheMu.Unlock()
	return v
}

func (a *App) setTempStorageCache(v TempStorageSummary) {
	root := a.root()
	root.statusCacheMu.Lock()
	root.tempStorageCache = v
	root.tempStorageAt = time.Now()
	root.tempStorageValid = true
	root.statusCacheMu.Unlock()
}

func (a *App) invalidateTempStorageCache() {
	root := a.root()
	root.statusCacheMu.Lock()
	root.tempStorageValid = false
	root.statusCacheMu.Unlock()
}

func (a *App) cachedStoreStatus() (any, bool) {
	root := a.root()
	now := time.Now()
	root.statusCacheMu.Lock()
	if root.storeStatusValid && now.Sub(root.storeStatusAt) < statusCacheTTL {
		v := root.storeStatusCache
		root.statusCacheMu.Unlock()
		return v, true
	}
	root.statusCacheMu.Unlock()

	st := root.ensureTranslationStore()
	if st == nil {
		return nil, false
	}
	root.storeStatusCount.Add(1)
	v := st.Status()
	root.statusCacheMu.Lock()
	root.storeStatusCache = v
	root.storeStatusAt = now
	root.storeStatusValid = true
	root.statusCacheMu.Unlock()
	return v, true
}

func (a *App) setStoreStatusCache(v store.StoreStatus) {
	root := a.root()
	root.statusCacheMu.Lock()
	root.storeStatusCache = v
	root.storeStatusAt = time.Now()
	root.storeStatusValid = true
	root.statusCacheMu.Unlock()
}

func (a *App) invalidateStoreStatusCache() {
	root := a.root()
	root.statusCacheMu.Lock()
	root.storeStatusValid = false
	root.statusCacheMu.Unlock()
}

func (a *App) cachedUpdateStatus() map[string]any {
	root := a.root()
	now := time.Now()
	root.statusCacheMu.Lock()
	if root.updateStatusValid && now.Sub(root.updateStatusAt) < statusCacheTTL {
		v := root.updateStatusCache
		root.statusCacheMu.Unlock()
		return v
	}
	root.statusCacheMu.Unlock()

	v := readUpdateStatusFile(root.dataDir)
	root.statusCacheMu.Lock()
	root.updateStatusCache = v
	root.updateStatusAt = now
	root.updateStatusValid = true
	root.statusCacheMu.Unlock()
	return v
}

func (a *App) invalidateUpdateStatusCache() {
	root := a.root()
	root.statusCacheMu.Lock()
	root.updateStatusValid = false
	root.statusCacheMu.Unlock()
}

func readUpdateStatusFile(dataDir string) map[string]any {
	var updateResult map[string]any
	if b, e := os.ReadFile(filepath.Join(dataDir, "update-status.json")); e == nil {
		_ = json.Unmarshal(b, &updateResult)
	}
	return updateResult
}
