package app

import (
	"encoding/json"
	"sync"
	"sync/atomic"
	"time"
)

const (
	liveThrottleInterval = time.Second
	statusCacheTTL       = 60 * time.Second
)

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
