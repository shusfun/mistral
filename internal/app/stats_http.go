package app

import (
	"crypto/subtle"
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

// --- App integration helpers ---

func (a *App) ensureStats() *translationStats {
	root := a.root()
	root.mu.Lock()
	if root.stats != nil {
		st := root.stats
		root.mu.Unlock()
		return st
	}
	root.mu.Unlock()

	collector := newTranslationStats()
	collector.onLiveChange = func() {
		root.markLiveDirty()
	}
	collector.routeKindLookup = root.routeKind
	if dbStore, _ := root.existingTranslationStore(); dbStore != nil {
		collector.loadFromStore(dbStore, time.Now())
	}

	root.mu.Lock()
	if root.stats != nil {
		existing := root.stats
		root.mu.Unlock()
		return existing
	}
	root.stats = collector
	root.mu.Unlock()
	return collector
}

func (a *App) statsFlushLoop() {
	ticker := time.NewTicker(statsFlushInterval)
	defer ticker.Stop()
	for {
		select {
		case <-a.closed:
			return
		case now := <-ticker.C:
			a.mu.Lock()
			st := a.stats
			dbStore := a.store
			a.mu.Unlock()
			if st == nil || !st.isDirty() {
				continue
			}
			if dbStore == nil {
				dbStore = a.ensureTranslationStore()
			}
			_ = st.flush(dbStore, now)
		}
	}
}

func (a *App) flushStatsOnClose(st *store.Store) {
	a.mu.Lock()
	collector := a.stats
	dir := a.dataDir
	a.mu.Unlock()
	if collector == nil || !collector.isDirty() {
		return
	}
	if st != nil {
		_ = collector.flush(st, time.Now())
		return
	}
	tmpStore, err := store.Open(filepath.Join(dir, "translation.sqlite3"), ValidTranslatedSegment)
	if err != nil {
		return
	}
	defer func() { _ = tmpStore.Close() }()
	_ = collector.flush(tmpStore, time.Now())
}

func (a *App) statsClientFromRequest(r *http.Request) statsClient {
	if r == nil {
		return statsClient{Key: "unknown", Type: "unknown", ID: "unknown"}
	}
	root := a.root()
	expected := root.token()
	if g, ok := root.clientGrantFromRequest(r); ok {
		cid := strings.ToLower(strings.TrimSpace(g.ClientID))
		return statsClient{Key: clientPresenceKey(g.ClientType, cid), Type: g.ClientType, ID: cid}
	}
	if value := r.Header.Get("Authorization"); strings.HasPrefix(value, "Bearer ") {
		bearer := strings.TrimPrefix(value, "Bearer ")
		if expected != "" && subtle.ConstantTimeCompare([]byte(bearer), []byte(expected)) == 1 {
			if r.Header.Get("X-Mistral-UI") == "1" {
				return statsClient{Key: "manager", Type: "manager", ID: "manager"}
			}
			return statsClient{Key: "api", Type: "api", ID: "api"}
		}
	}
	if expected != "" {
		if c, err := r.Cookie("mistral_session"); err == nil && subtle.ConstantTimeCompare([]byte(c.Value), []byte(expected)) == 1 {
			return statsClient{Key: "manager", Type: "manager", ID: "manager"}
		}
	}
	return statsClient{Key: "unknown", Type: "unknown", ID: "unknown"}
}

func (a *App) recordStatRequest(r *http.Request, routeID, model string, count int) {
	if count <= 0 {
		return
	}
	a.root().ensureStats().recordRequest(time.Now(), a.statsClientFromRequest(r), routeID, model, count)
}

func (a *App) recordStatVerbatim(r *http.Request, source string) {
	a.root().ensureStats().recordVerbatim(time.Now(), a.statsClientFromRequest(r), source)
}

func (a *App) recordStatTerm(r *http.Request, source string) {
	a.root().ensureStats().recordTerm(time.Now(), a.statsClientFromRequest(r), source)
}

func (a *App) recordStatLookupHit(r *http.Request, source, hitSource string) {
	rid, model := "cache", ""
	if parsedRID, parsedModel := store.ParseScopeRouteAndModel(hitSource); parsedRID != "" {
		rid, model = parsedRID, parsedModel
	}
	a.root().ensureStats().recordCacheHitKind(time.Now(), a.statsClientFromRequest(r), rid, model, source, hitSource)
}

func (a *App) recordStatLookupBatch(r *http.Request, items []store.LookupItem, res store.LookupResult) {
	if len(items) == 0 || len(res.Translations) == 0 {
		return
	}
	stats := a.root().ensureStats()
	client := a.statsClientFromRequest(r)
	now := time.Now()
	for i, item := range items {
		if i >= len(res.Translations) || res.Translations[i] == nil {
			continue
		}
		src := ""
		if i < len(res.Sources) {
			src = res.Sources[i]
		}
		if src == "term" {
			stats.recordTerm(now, client, item.Source)
			continue
		}
		rid, model := "cache", ""
		if parsedRID, parsedModel := store.ParseScopeRouteAndModel(src); parsedRID != "" {
			rid, model = parsedRID, parsedModel
		}
		stats.recordCacheHitKind(now, client, rid, model, item.Source, src)
	}
}

type segmentStatTracker struct {
	mu               sync.Mutex
	stats            *translationStats
	client           statsClient
	source           string
	count            int
	started          time.Time
	priorFailed      bool
	firstFailedRoute string
	firstFailedError string
	done             bool
}

func (a *App) newSegmentStat(r *http.Request, source string, count int) *segmentStatTracker {
	return &segmentStatTracker{
		stats:   a.root().ensureStats(),
		client:  a.statsClientFromRequest(r),
		source:  source,
		count:   count,
		started: time.Now(),
	}
}

func (t *segmentStatTracker) req(routeID, model string, count int) {
	if t == nil || count <= 0 {
		return
	}
	t.stats.recordRequest(time.Now(), t.client, routeID, model, count)
}

func (t *segmentStatTracker) ok(routeID, model string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	if t.done {
		t.mu.Unlock()
		return
	}
	t.done = true
	fallback := t.priorFailed
	fromRoute := t.firstFailedRoute
	fromErr := t.firstFailedError
	t.mu.Unlock()
	t.stats.recordSuccessWithFallbackN(time.Now(), t.client, routeID, model, t.source, t.count, time.Since(t.started).Milliseconds(), fallback, fromRoute, fromErr)
}

func (t *segmentStatTracker) termMissed(routeID, model string, count int) {
	if t == nil || count <= 0 {
		return
	}
	t.stats.recordTermMissed(time.Now(), t.client, routeID, model, count)
}

func (t *segmentStatTracker) fail(routeID, model string, err error) {
	if t == nil {
		return
	}
	code := "translation_failed"
	if err != nil && strings.TrimSpace(err.Error()) != "" {
		code = err.Error()
	}
	t.mu.Lock()
	t.priorFailed = true
	if t.firstFailedRoute == "" {
		t.firstFailedRoute = routeID
		t.firstFailedError = code
	}
	t.mu.Unlock()
	t.stats.recordAttemptFailureN(time.Now(), t.client, routeID, model, code, t.count)
}

func (t *segmentStatTracker) giveUp(routeID, model string, err error) {
	if t == nil {
		return
	}
	t.mu.Lock()
	if t.done {
		t.mu.Unlock()
		return
	}
	t.done = true
	t.mu.Unlock()
	code := "translation_failed"
	if err != nil && strings.TrimSpace(err.Error()) != "" {
		code = err.Error()
	}
	t.stats.recordTerminalFailureN(time.Now(), t.client, routeID, model, code, t.count)
}

type proxyStatTracker struct {
	stats   *translationStats
	client  statsClient
	model   string
	source  string
	started time.Time
	status  int
	done    bool
}

func (a *App) newProxyStat(r *http.Request, model string, body []byte) *proxyStatTracker {
	var parsed struct {
		Messages []struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"messages"`
	}
	var b strings.Builder
	if json.Unmarshal(body, &parsed) == nil {
		for _, m := range parsed.Messages {
			if m.Role == "user" || m.Role == "" {
				b.WriteString(m.Content)
			}
		}
	}
	return &proxyStatTracker{
		stats:   a.root().ensureStats(),
		client:  a.statsClientFromRequest(r),
		model:   model,
		source:  b.String(),
		started: time.Now(),
	}
}

func (t *proxyStatTracker) noteStatus(status int) {
	if t != nil {
		t.status = status
	}
}

func (t *proxyStatTracker) finish(status int, errCode string) {
	if t == nil || t.done {
		return
	}
	t.done = true
	if status > 0 {
		t.status = status
	}
	if errCode != "" {
		t.stats.recordRequest(time.Now(), t.client, "local", t.model, 1)
		t.stats.recordFailure(time.Now(), t.client, "local", t.model, errCode)
		return
	}
	if t.status >= 400 {
		t.stats.recordRequest(time.Now(), t.client, "local", t.model, 1)
		t.stats.recordFailure(time.Now(), t.client, "local", t.model, "engine_inference_failed")
		return
	}
	t.stats.recordRequest(time.Now(), t.client, "local", t.model, 1)
	t.stats.recordSuccess(time.Now(), t.client, "local", t.model, t.source, time.Since(t.started).Milliseconds(), false)
}

func (a *App) recordStatProxyFailure(r *http.Request, model string, err error) {
	if r == nil || r.URL.Path != "/v1/chat/completions" {
		return
	}
	code := "engine_connection_failed"
	if err != nil && strings.TrimSpace(err.Error()) != "" {
		code = err.Error()
	}
	a.root().ensureStats().recordFailure(time.Now(), a.statsClientFromRequest(r), "local", model, code)
}

func (a *App) statsHandler(w http.ResponseWriter, r *http.Request) {
	if !a.isAdminRequest(r) {
		fail(w, 401, "invalid_token")
		return
	}
	window := strings.TrimSpace(r.URL.Query().Get("window"))
	if _, _, _, ok := resolveStatsWindowBounds(time.Now(), window); !ok {
		fail(w, 400, "invalid_request")
		return
	}
	root := a.root()
	root.mu.Lock()
	chLabels := make(map[string]string, len(root.config.Channels))
	for _, ch := range root.config.Channels {
		chLabels[ch.ID] = ch.Label
	}
	root.mu.Unlock()
	grantLabels := root.clientGrantLabels()
	resp := root.ensureStats().query(time.Now(), window, chLabels, grantLabels)
	writeJSON(w, 200, resp)
}
