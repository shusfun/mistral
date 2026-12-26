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

var (
	tempStorageScanner = scanTempStorage
	updateStatusReader = readUpdateStatusFile
)

type statusCacheEntry[T any] struct {
	mu       sync.Mutex
	val      T
	at       time.Time
	valid    bool
	gen      uint64
	inflight bool
	done     chan struct{}
}

func (c *statusCacheEntry[T]) get(ttl time.Duration, load func() (T, bool)) (T, bool) {
	for {
		now := time.Now()
		c.mu.Lock()
		if c.valid && now.Sub(c.at) < ttl {
			v := c.val
			c.mu.Unlock()
			return v, true
		}
		if c.inflight {
			ch := c.done
			c.mu.Unlock()
			<-ch
			continue
		}
		myGen := c.gen
		ch := make(chan struct{})
		c.inflight = true
		c.done = ch
		c.mu.Unlock()

		var v T
		var ok bool
		func() {
			defer func() {
				if r := recover(); r != nil {
					c.mu.Lock()
					c.inflight = false
					c.done = nil
					close(ch)
					c.mu.Unlock()
					panic(r)
				}
			}()
			v, ok = load()
		}()

		c.mu.Lock()
		if ok && c.gen == myGen {
			c.val = v
			c.at = time.Now()
			c.valid = true
		}
		c.inflight = false
		c.done = nil
		close(ch)
		c.mu.Unlock()
		return v, ok
	}
}

func (c *statusCacheEntry[T]) set(v T) {
	c.mu.Lock()
	c.gen++
	c.val = v
	c.at = time.Now()
	c.valid = true
	c.mu.Unlock()
}

func (c *statusCacheEntry[T]) invalidate() {
	c.mu.Lock()
	c.gen++
	c.valid = false
	c.mu.Unlock()
}

type sseSubscriber struct {
	isAdmin   bool
	inProcess bool
	grantID   string
	notify    chan struct{}

	mu            sync.Mutex
	pendingStatus []byte
	pendingLive   []byte
	pendingPing   bool
	closed        bool
}

func newSSESubscriber(isAdmin, inProcess bool, grantID string) *sseSubscriber {
	return &sseSubscriber{isAdmin: isAdmin, inProcess: inProcess, grantID: grantID, notify: make(chan struct{}, 1)}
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
	mu                    sync.Mutex
	subs                  map[*sseSubscriber]struct{}
	running               bool
	wakeCh                chan struct{}
	statusAdminDirty      bool
	statusClientDirty     bool
	statusAdminGen        uint64
	statusClientGen       uint64
	liveDirty             bool
	liveUrgent            bool
	lastStatusAdminData   []byte
	lastStatusAdminFrame  []byte
	lastStatusClientData  []byte
	lastStatusClientFrame []byte
	lastLiveData          []byte
	lastLiveFrame         []byte
	lastLiveSentAt        time.Time
	statusMarshalCount    atomic.Int64
	liveMarshalCount      atomic.Int64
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
	h.statusAdminDirty = true
	h.statusClientDirty = true
	h.statusAdminGen++
	h.statusClientGen++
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
	h.statusAdminDirty = true
	h.statusClientDirty = true
	h.statusAdminGen++
	h.statusClientGen++
	h.liveDirty = true
	h.liveUrgent = true
	hasSubs := len(h.subs) > 0
	h.mu.Unlock()
	if hasSubs {
		h.wake()
	}
}

func (a *App) closeSSESubscribers(match func(*sseSubscriber) bool) {
	root := a.root()
	root.eventsMu.Lock()
	h := root.hub
	root.eventsMu.Unlock()
	if h == nil {
		return
	}
	h.mu.Lock()
	var toClose []*sseSubscriber
	for sub := range h.subs {
		if match(sub) {
			toClose = append(toClose, sub)
			delete(h.subs, sub)
		}
	}
	h.mu.Unlock()
	for _, sub := range toClose {
		sub.close()
	}
	if len(toClose) > 0 {
		h.wake()
	}
}
func (a *App) closeHTTPSSE() {
	a.closeSSESubscribers(func(s *sseSubscriber) bool { return !s.inProcess })
}
func (a *App) closeGrantSSE(grantID string) {
	if grantID != "" {
		a.closeSSESubscribers(func(s *sseSubscriber) bool { return s.grantID == grantID })
	}
}

func (a *App) buildSSEStatusData(isAdmin bool) []byte {
	root := a.root()
	health := root.routeHealthSnapshot()
	root.mu.Lock()
	c := cloneConfig(root.config)
	views := make([]ChannelView, len(root.config.Channels))
	for i, ch := range root.config.Channels {
		views[i] = channelToView(ch)
	}
	order := append([]string(nil), root.config.RouteOrder...)
	fastlane := root.config.ColdStartFastlane
	fallbackAny := root.config.CacheFallbackAny
	root.mu.Unlock()

	c.Token = ""
	c.Channels = nil
	revision := ""
	for _, in := range a.installedSnapshot() {
		if in.Kind == "model" && in.ID == c.Model && (c.ModelVersion == "" || c.ModelVersion == in.Version) {
			revision = in.Version + ":" + in.SHA256
			if c.ModelVersion == "" {
				c.ModelVersion = in.Version
			}
		}
	}
	var storeStat any
	if ss, ok := root.cachedStoreStatus(); ok {
		storeStat = ss
	}

	payload := map[string]any{
		"status":              a.stateSnapshot(),
		"settings":            c,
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
		"temp_storage":        root.cachedTempStorage(),
		"translation_store":   storeStat,
		"model_revision":      revision,
		"update_result":       root.cachedUpdateStatus(),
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

	grantLabels := root.clientGrantLabels()
	root.mu.Lock()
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

	inflightUnique, inflightCoalesced := inflightCounts(root)
	return LiveSnapshot{
		StatsVersion:      statsVer,
		PrimaryRoute:      primary,
		RouteHealth:       health,
		Window1m:          win,
		SinceStart:        stats.sinceStartSnapshot(),
		Window1h:          stats.window1hSnapshot(now),
		RecentSegments:    recent,
		CurateRunning:     curateRunning,
		InflightUnique:    inflightUnique,
		InflightCoalesced: inflightCoalesced,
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
	stats := root.stats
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
	for _, p := range root.clientPresence {
		if p != nil && !p.lastSeenAt.IsZero() {
			consider(p.lastSeenAt.Add(clientPresenceOnlineWindow))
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
	if stats != nil {
		if t, ok := stats.nextWindowExpiry(now); ok {
			consider(t)
		}
	}
	return earliest, has
}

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

// --- /api/v1/status caches with TTL + singleflight + gen invalidation ---

func (a *App) cachedTempStorage() TempStorageSummary {
	root := a.root()
	v, _ := root.tempStorageCache.get(statusCacheTTL, func() (TempStorageSummary, bool) {
		root.tempScanCount.Add(1)
		return tempStorageScanner(root.dataDir), true
	})
	return v
}

func (a *App) setTempStorageCache(v TempStorageSummary) {
	a.root().tempStorageCache.set(v)
}

func (a *App) invalidateTempStorageCache() {
	a.root().tempStorageCache.invalidate()
}

// storeStatusNotOpened is returned as the translation_store placeholder when the
// store has not been opened yet, preventing status/SSE polling from materializing
// translation.sqlite3 on disk in idle plugin mode.
func storeStatusNotOpened() map[string]any {
	return map[string]any{"state": "not_opened"}
}

func (a *App) cachedStoreStatus() (any, bool) {
	root := a.root()
	root.mu.Lock()
	st := root.store
	root.mu.Unlock()
	if st == nil {
		return storeStatusNotOpened(), true
	}
	v, ok := root.storeStatusCache.get(statusCacheTTL, func() (store.StoreStatus, bool) {
		root.mu.Lock()
		cur := root.store
		root.mu.Unlock()
		if cur == nil {
			return store.StoreStatus{}, false
		}
		root.storeStatusCount.Add(1)
		return cur.Status(), true
	})
	if !ok {
		return storeStatusNotOpened(), true
	}
	return v, true
}

func (a *App) setStoreStatusCache(v store.StoreStatus) {
	a.root().storeStatusCache.set(v)
}

func (a *App) invalidateStoreStatusCache() {
	a.root().storeStatusCache.invalidate()
}

func (a *App) cachedUpdateStatus() map[string]any {
	root := a.root()
	v, _ := root.updateStatusCache.get(statusCacheTTL, func() (map[string]any, bool) {
		return updateStatusReader(root.dataDir), true
	})
	root.mu.Lock()
	checkedAt := root.lastCheckedAt
	checkedVer := root.lastCheckedVersion
	root.mu.Unlock()
	if checkedAt == "" {
		return v
	}
	merged := make(map[string]any, len(v)+2)
	for k, val := range v {
		merged[k] = val
	}
	merged["last_checked_at"] = checkedAt
	if checkedVer != "" {
		merged["last_checked_version"] = checkedVer
	}
	return merged
}

func (a *App) invalidateUpdateStatusCache() {
	a.root().updateStatusCache.invalidate()
}

func readUpdateStatusFile(dataDir string) map[string]any {
	var updateResult map[string]any
	if b, e := os.ReadFile(filepath.Join(dataDir, "update-status.json")); e == nil {
		_ = json.Unmarshal(b, &updateResult)
	}
	return updateResult
}
