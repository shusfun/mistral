package app

import (
	"crypto/rand"
	"crypto/subtle"
	"fmt"
	"math/big"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	clientAPIVersion           = 1
	minClientAPIVersion        = 1
	clientTypeBrowserExtension = "browser_extension"
	clientTypeT3PowerTools     = "t3_powertools"
	maxClientLabelRunes        = 120
	maxClientVersionRunes      = 64
	maxPendingPairings         = 32
	maxClientPresenceEntries   = 128
	clientPresenceTTL          = 24 * time.Hour
	pairPopupCooldown          = 30 * time.Second
	pairRateWindow             = time.Minute
	maxPairRequestsPerClient   = 6
	maxPairRequestsGlobal      = 30
)

type pairRateState struct {
	globalTimes  []time.Time
	clientTimes  map[string][]time.Time
	lastNotified map[string]time.Time
}

// Caller holds pairingMu on the root App.
func (a *App) ensurePairRateLocked() *pairRateState {
	if a.pairRate == nil {
		a.pairRate = &pairRateState{
			clientTimes:  make(map[string][]time.Time),
			lastNotified: make(map[string]time.Time),
		}
	}
	return a.pairRate
}

func pruneTimes(list []time.Time, cutoff time.Time) []time.Time {
	n := 0
	for _, ts := range list {
		if !ts.Before(cutoff) {
			list[n] = ts
			n++
		}
	}
	return list[:n]
}

var t3ClientIDRe = regexp.MustCompile(`^[a-z0-9-]{8,64}$`)

type ClientGrant struct {
	ID         string    `json:"id"`
	ClientType string    `json:"client_type"` // "browser_extension" | "t3_powertools"
	ClientID   string    `json:"client_id"`
	Token      string    `json:"token"`
	Label      string    `json:"label,omitempty"`
	Version    string    `json:"version,omitempty"`
	CreatedAt  time.Time `json:"created_at"`
}

type clientPresenceEntry struct {
	lastSeenAt      time.Time
	reportedVersion string
}

type PairingTicket struct {
	RequestID   string `json:"request_id"`
	Code        string `json:"code"`
	ClientType  string `json:"client_type"`
	ClientID    string `json:"client_id"`
	ClientLabel string `json:"client_label,omitempty"`
	ExtensionID string `json:"extension_id,omitempty"`
	Version     string `json:"version,omitempty"`
	Status      string `json:"status"` // "pending" | "approved" | "rejected"
	// Reauthorize is derived on read (never stored): true when approving this
	// ticket would replace an existing grant for the same client_type+client_id.
	Reauthorize bool      `json:"reauthorize"`
	IssuedToken string    `json:"-"`
	CreatedAt   time.Time `json:"created_at"`
	ExpiresAt   time.Time `json:"expires_at"`
}

func randomSixDigitCode() string {
	n, err := rand.Int(rand.Reader, big.NewInt(900000))
	if err != nil {
		return "100000"
	}
	return fmt.Sprintf("%06d", n.Int64()+100000)
}

func parseExtensionOriginID(r *http.Request) (string, bool) {
	origin := r.Header.Get("Origin")
	u, ok := parseStrictOrigin(origin)
	if !ok || u.Scheme != "chrome-extension" || u.Host == "" {
		return "", false
	}
	return strings.ToLower(strings.TrimSpace(u.Host)), true
}

var extensionAllowedRoutes = map[string]bool{
	"/healthz":                    true,
	"/api/v1/status":              true,
	"/api/v1/capabilities":        true,
	"/api/v1/events":              true,
	"/api/v1/manager/show":        true,
	"/api/v1/translate":           true,
	"/api/v1/translate/lookup":    true,
	"/api/v1/translate/stream":    true,
	"/api/v1/translate/priority":  true,
	"/api/v1/revisions":           true,
	"/api/v1/revisions/history":   true,
	"/api/v1/extension/heartbeat": true,
}

func clientPresenceKey(clientType, clientID string) string {
	return clientType + ":" + strings.ToLower(strings.TrimSpace(clientID))
}

func (a *App) recordClientSeen(clientType, clientID, version string) {
	if clientType == "" || clientID == "" {
		return
	}
	root := a.root()
	key := clientPresenceKey(clientType, clientID)
	now := time.Now().UTC()
	cutoff := now.Add(-clientPresenceTTL)
	root.mu.Lock()
	if root.clientPresence == nil {
		root.clientPresence = make(map[string]*clientPresenceEntry)
	}
	for k, e := range root.clientPresence {
		if e == nil || e.lastSeenAt.Before(cutoff) {
			delete(root.clientPresence, k)
		}
	}
	entry := root.clientPresence[key]
	dirty := false
	if entry == nil {
		for len(root.clientPresence) >= maxClientPresenceEntries {
			var oldestKey string
			var oldestTime time.Time
			for k, e := range root.clientPresence {
				if oldestKey == "" || e.lastSeenAt.Before(oldestTime) {
					oldestKey = k
					oldestTime = e.lastSeenAt
				}
			}
			if oldestKey == "" {
				break
			}
			delete(root.clientPresence, oldestKey)
		}
		entry = &clientPresenceEntry{}
		root.clientPresence[key] = entry
		dirty = true
	} else if entry.lastSeenAt.IsZero() || now.Sub(entry.lastSeenAt) >= 5*time.Minute {
		dirty = true
	}
	entry.lastSeenAt = now
	if v := strings.TrimSpace(version); v != "" && v != entry.reportedVersion {
		entry.reportedVersion = v
		dirty = true
	}
	root.mu.Unlock()
	if dirty {
		root.markStatusDirty()
	}
}

func (a *App) findClientGrantByBearer(r *http.Request, bearer string) (ClientGrant, bool) {
	if bearer == "" {
		return ClientGrant{}, false
	}
	rawOrigin := strings.TrimSpace(r.Header.Get("Origin"))
	extID, hasExtOrigin := parseExtensionOriginID(r)
	if hasExtOrigin && !a.allowedExtensionID(extID) {
		return ClientGrant{}, false
	}
	root := a.root()
	root.mu.Lock()
	grants := append([]ClientGrant(nil), root.config.ClientTokens...)
	root.mu.Unlock()
	for _, g := range grants {
		if g.Token == "" {
			continue
		}
		if g.ClientType == clientTypeT3PowerTools {
			if rawOrigin != "" {
				continue
			}
		} else {
			if hasExtOrigin && g.ClientID != "" && !strings.EqualFold(g.ClientID, extID) {
				continue
			}
		}
		if subtle.ConstantTimeCompare([]byte(bearer), []byte(g.Token)) == 1 {
			return g, true
		}
	}
	return ClientGrant{}, false
}

func (a *App) authorizedExtensionGrant(r *http.Request, bearer string) (ClientGrant, bool) {
	if bearer == "" || !extensionAllowedRoutes[r.URL.Path] {
		return ClientGrant{}, false
	}
	g, ok := a.findClientGrantByBearer(r, bearer)
	if !ok {
		return ClientGrant{}, false
	}
	a.recordClientSeen(g.ClientType, g.ClientID, "")
	return g, true
}

func (a *App) authorizedExtensionToken(r *http.Request, bearer string) bool {
	_, ok := a.authorizedExtensionGrant(r, bearer)
	return ok
}

func (a *App) prunePairingsLocked() {
	now := time.Now().UTC()
	for id, t := range a.pendingPairings {
		if now.After(t.ExpiresAt) {
			delete(a.pendingPairings, id)
		}
	}
}

func (a *App) PendingPairing(requestID string) (PairingTicket, bool) {
	if requestID == "" {
		return PairingTicket{}, false
	}
	root := a.root()
	root.pairingMu.Lock()
	root.prunePairingsLocked()
	t, ok := root.pendingPairings[requestID]
	if !ok || t.Status != "pending" {
		root.pairingMu.Unlock()
		return PairingTicket{}, false
	}
	out := *t
	root.pairingMu.Unlock()
	root.mu.Lock()
	out.Reauthorize = root.hasClientGrantLocked(out.grantKey())
	root.mu.Unlock()
	return out, true
}

// grantKey returns the (client_type, client_id) an approval of this ticket
// writes; it mirrors the normalisation in extensionPairApprove.
func (t PairingTicket) grantKey() (string, string) {
	cType := t.ClientType
	if cType == "" {
		cType = clientTypeBrowserExtension
	}
	cID := t.ClientID
	if cID == "" {
		cID = t.ExtensionID
	}
	return cType, cID
}

func grantMatches(g ClientGrant, clientType, clientID string) bool {
	return g.ClientType == clientType && strings.EqualFold(g.ClientID, clientID)
}

// Caller holds root.mu.
func (a *App) hasClientGrantLocked(clientType, clientID string) bool {
	for _, g := range a.config.ClientTokens {
		if grantMatches(g, clientType, clientID) {
			return true
		}
	}
	return false
}

func safeGrantLabel(clientType, clientID, clientLabel string) string {
	if l := strings.TrimSpace(clientLabel); l != "" {
		return l
	}
	if clientType == clientTypeT3PowerTools {
		return "T3 PowerTools"
	}
	short := clientID
	if len(short) > 8 {
		short = short[:8]
	}
	if short == "" {
		return "轻译 Chromium"
	}
	return "轻译 Chromium (" + short + ")"
}

func (a *App) extensionPairRequest(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	rawOrigin := strings.TrimSpace(r.Header.Get("Origin"))
	extID, hasExtOrigin := parseExtensionOriginID(r)
	var body struct {
		ClientType  string `json:"client_type"`
		ClientID    string `json:"client_id"`
		ClientLabel string `json:"client_label"`
		ExtensionID string `json:"extension_id"`
		Version     string `json:"version"`
	}
	if status, code := decodeStrict(w, r, 16*1024, &body); status != 0 {
		fail(w, status, code)
		return
	}

	clientType := strings.TrimSpace(strings.ToLower(body.ClientType))
	if clientType == "" {
		clientType = clientTypeBrowserExtension
	}
	var clientID string
	switch clientType {
	case clientTypeBrowserExtension:
		if !hasExtOrigin {
			fail(w, 403, "origin_rejected")
			return
		}
		clientID = extID
		if bc := strings.ToLower(strings.TrimSpace(body.ClientID)); bc != "" && bc != extID {
			fail(w, 403, "origin_rejected")
			return
		}
		if be := strings.ToLower(strings.TrimSpace(body.ExtensionID)); be != "" && be != extID {
			fail(w, 403, "origin_rejected")
			return
		}
		if !root.allowedExtensionID(clientID) {
			fail(w, 403, "origin_rejected")
			return
		}
	case clientTypeT3PowerTools:
		if rawOrigin != "" {
			fail(w, 403, "origin_rejected")
			return
		}
		clientID = strings.ToLower(strings.TrimSpace(body.ClientID))
		if !t3ClientIDRe.MatchString(clientID) {
			fail(w, 400, "invalid_client_id")
			return
		}
	default:
		fail(w, 400, "invalid_client_type")
		return
	}

	clientLabel := strings.TrimSpace(body.ClientLabel)
	version := strings.TrimSpace(body.Version)
	if utf8.RuneCountInString(clientLabel) > maxClientLabelRunes || utf8.RuneCountInString(version) > maxClientVersionRunes {
		fail(w, 400, "invalid_request")
		return
	}

	now := time.Now().UTC()
	cutoff := now.Add(-pairRateWindow)
	clientKey := clientPresenceKey(clientType, clientID)

	root.pairingMu.Lock()
	rate := root.ensurePairRateLocked()
	rate.globalTimes = pruneTimes(rate.globalTimes, cutoff)
	for k, ts := range rate.clientTimes {
		pruned := pruneTimes(ts, cutoff)
		if len(pruned) == 0 {
			delete(rate.clientTimes, k)
		} else {
			rate.clientTimes[k] = pruned
		}
	}
	for k, t := range rate.lastNotified {
		if t.Before(now.Add(-10 * time.Minute)) {
			delete(rate.lastNotified, k)
		}
	}
	if len(rate.globalTimes) >= maxPairRequestsGlobal {
		retryAfter := int(rate.globalTimes[0].Add(pairRateWindow).Sub(now).Seconds()) + 1
		if retryAfter < 1 {
			retryAfter = 1
		}
		root.pairingMu.Unlock()
		w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
		fail(w, 429, "rate_limited")
		return
	}
	ct := rate.clientTimes[clientKey]
	if len(ct) >= maxPairRequestsPerClient {
		retryAfter := int(ct[0].Add(pairRateWindow).Sub(now).Seconds()) + 1
		if retryAfter < 1 {
			retryAfter = 1
		}
		root.pairingMu.Unlock()
		w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
		fail(w, 429, "rate_limited")
		return
	}
	rate.globalTimes = append(rate.globalTimes, now)
	rate.clientTimes[clientKey] = append(ct, now)

	if root.pendingPairings == nil {
		root.pendingPairings = make(map[string]*PairingTicket)
	}
	root.prunePairingsLocked()
	var ticket *PairingTicket
	pendingCount := 0
	for _, existing := range root.pendingPairings {
		if existing.Status == "pending" {
			pendingCount++
			if existing.ClientType == clientType && existing.ClientID == clientID {
				ticket = existing
				if version != "" {
					ticket.Version = version
				}
				if clientLabel != "" {
					ticket.ClientLabel = clientLabel
				}
			}
		}
	}
	created := false
	shouldNotify := false
	if ticket == nil {
		if pendingCount >= maxPendingPairings {
			root.pairingMu.Unlock()
			fail(w, 429, "too_many_pending_pairings")
			return
		}
		ticket = &PairingTicket{
			RequestID:   randomToken()[:24],
			Code:        randomSixDigitCode(),
			ClientType:  clientType,
			ClientID:    clientID,
			ClientLabel: clientLabel,
			Version:     version,
			Status:      "pending",
			CreatedAt:   now,
			ExpiresAt:   now.Add(5 * time.Minute),
		}
		if clientType == clientTypeBrowserExtension {
			ticket.ExtensionID = clientID
		}
		root.pendingPairings[ticket.RequestID] = ticket
		created = true
		shouldNotify = true
		rate.lastNotified[clientKey] = now
	} else if last, ok := rate.lastNotified[clientKey]; !ok || now.Sub(last) >= pairPopupCooldown {
		shouldNotify = true
		rate.lastNotified[clientKey] = now
	}
	requestID := ticket.RequestID
	resp := map[string]any{
		"request_id": ticket.RequestID,
		"code":       ticket.Code,
		"status":     ticket.Status,
		"expires_at": ticket.ExpiresAt,
	}
	root.pairingMu.Unlock()

	if created {
		root.notifyEventSubscribers()
	}
	if created || shouldNotify {
		root.mu.Lock()
		d := root.desktop
		root.mu.Unlock()
		if d != nil {
			if _, ok := d.(interface{ PairingRequested(string) }); ok {
				if created {
					root.notifyPairingRequested(requestID)
				}
			} else if shouldNotify {
				d.Show()
			}
		}
	}
	writeJSON(w, 200, resp)
}

func (a *App) extensionPairPoll(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	reqID := strings.TrimSpace(r.URL.Query().Get("request_id"))
	if reqID == "" {
		fail(w, 400, "invalid_request")
		return
	}
	rawOrigin := strings.TrimSpace(r.Header.Get("Origin"))
	extID, hasOrigin := parseExtensionOriginID(r)

	root.pairingMu.Lock()
	defer root.pairingMu.Unlock()
	root.prunePairingsLocked()
	t, ok := root.pendingPairings[reqID]
	if !ok {
		writeJSON(w, 200, map[string]any{"status": "expired"})
		return
	}
	if t.ClientType == clientTypeT3PowerTools && rawOrigin != "" {
		fail(w, 403, "origin_rejected")
		return
	}
	if hasOrigin && (t.ClientType != clientTypeBrowserExtension || t.ClientID != extID) {
		fail(w, 403, "origin_rejected")
		return
	}
	switch t.Status {
	case "approved":
		tok := t.IssuedToken
		delete(root.pendingPairings, reqID)
		writeJSON(w, 200, map[string]any{
			"status":            "approved",
			"token":             tok,
			"extension_version": root.ExtensionBundleVersion(),
			"api_version":       clientAPIVersion,
		})
	case "rejected":
		delete(root.pendingPairings, reqID)
		writeJSON(w, 200, map[string]any{"status": "rejected"})
	default:
		writeJSON(w, 200, map[string]any{
			"status":     "pending",
			"code":       t.Code,
			"expires_at": t.ExpiresAt,
		})
	}
}

func (a *App) extensionPairApprove(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var body struct {
		RequestID string `json:"request_id"`
	}
	if status, code := decodeStrict(w, r, 16*1024, &body); status != 0 {
		fail(w, status, code)
		return
	}
	if strings.TrimSpace(body.RequestID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	root.pairingMu.Lock()
	root.prunePairingsLocked()
	t, ok := root.pendingPairings[strings.TrimSpace(body.RequestID)]
	if !ok || t.Status != "pending" {
		root.pairingMu.Unlock()
		fail(w, 404, "pairing_not_found")
		return
	}
	cType, cID := t.grantKey()
	newToken := randomToken()
	grant := ClientGrant{
		ID:         randomToken()[:12],
		ClientType: cType,
		ClientID:   cID,
		Token:      newToken,
		Label:      safeGrantLabel(cType, cID, t.ClientLabel),
		Version:    t.Version,
		CreatedAt:  time.Now().UTC(),
	}
	t.Status = "approved"
	t.IssuedToken = newToken
	root.pairingMu.Unlock()

	root.mu.Lock()
	filtered := make([]ClientGrant, 0, len(root.config.ClientTokens)+1)
	for _, existing := range root.config.ClientTokens {
		if !grantMatches(existing, grant.ClientType, grant.ClientID) {
			filtered = append(filtered, existing)
		}
	}
	filtered = append(filtered, grant)
	root.config.ClientTokens = filtered
	root.mu.Unlock()
	root.recordClientSeen(grant.ClientType, grant.ClientID, grant.Version)

	if err := root.save(); err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	root.notifyEventSubscribers()
	writeJSON(w, 200, map[string]any{"ok": true, "grant_id": grant.ID})
}

func (a *App) extensionPairReject(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var body struct {
		RequestID string `json:"request_id"`
	}
	if status, code := decodeStrict(w, r, 16*1024, &body); status != 0 {
		fail(w, status, code)
		return
	}
	reqID := strings.TrimSpace(body.RequestID)
	if reqID == "" {
		fail(w, 400, "invalid_json")
		return
	}
	root.pairingMu.Lock()
	root.prunePairingsLocked()
	t, ok := root.pendingPairings[reqID]
	if !ok {
		root.pairingMu.Unlock()
		fail(w, 404, "pairing_not_found")
		return
	}
	if t.Status != "pending" {
		root.pairingMu.Unlock()
		fail(w, 409, "pairing_not_pending")
		return
	}
	t.Status = "rejected"
	root.pairingMu.Unlock()
	root.notifyEventSubscribers()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) extensionPairRevoke(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var body struct {
		ID string `json:"id"`
	}
	if status, code := decodeStrict(w, r, 16*1024, &body); status != 0 {
		fail(w, status, code)
		return
	}
	if strings.TrimSpace(body.ID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	root.mu.Lock()
	next := make([]ClientGrant, 0, len(root.config.ClientTokens))
	for _, g := range root.config.ClientTokens {
		if g.ID != body.ID && !strings.EqualFold(g.ClientID, body.ID) {
			next = append(next, g)
		} else {
			delete(root.clientPresence, clientPresenceKey(g.ClientType, g.ClientID))
		}
	}
	root.config.ClientTokens = next
	root.mu.Unlock()
	if err := root.save(); err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	root.notifyEventSubscribers()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) extensionHeartbeat(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var body struct {
		Version string `json:"version"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if status, code := decodeCompat(w, r, 4096, &body); status != 0 {
			fail(w, status, code)
			return
		}
	}
	if authHdr := r.Header.Get("Authorization"); strings.HasPrefix(authHdr, "Bearer ") {
		bearer := strings.TrimPrefix(authHdr, "Bearer ")
		if g, ok := root.findClientGrantByBearer(r, bearer); ok {
			root.recordClientSeen(g.ClientType, g.ClientID, body.Version)
		}
	}

	root.mu.Lock()
	cfg := root.config
	cfg.Channels = cloneChannels(root.config.Channels)
	cfg.RouteOrder = append([]string(nil), root.config.RouteOrder...)
	root.mu.Unlock()

	targetLang := cfg.DefaultTargetLang
	if targetLang == "" {
		targetLang = "zh-CN"
	}
	writeJSON(w, 200, map[string]any{
		"ok":                     true,
		"manager_version":        Version,
		"api_version":            clientAPIVersion,
		"min_client_api_version": minClientAPIVersion,
		"extension_version":      root.ExtensionBundleVersion(),
		"routing":                deriveLegacyRoutingLabel(cfg),
		"default_target_lang":    targetLang,
		"cloud_configured":       hasAnyEnabledCloudChannel(cfg),
		"routes":                 root.routeSummaryList(),
	})
}

func (a *App) extensionStatusSnapshot() map[string]any {
	return a.extensionStatusSnapshotFor(true)
}

func (a *App) extensionStatusSnapshotFor(includePending bool) map[string]any {
	root := a.root()
	var pending []PairingTicket
	if includePending {
		root.pairingMu.Lock()
		root.prunePairingsLocked()
		pending = make([]PairingTicket, 0, len(root.pendingPairings))
		for _, t := range root.pendingPairings {
			if t.Status == "pending" {
				pending = append(pending, *t)
			}
		}
		root.pairingMu.Unlock()
		sort.Slice(pending, func(i, j int) bool { return pending[i].CreatedAt.Before(pending[j].CreatedAt) })
	}

	root.mu.Lock()
	for i := range pending {
		pending[i].Reauthorize = root.hasClientGrantLocked(pending[i].grantKey())
	}
	grants := make([]map[string]any, 0, len(root.config.ClientTokens))
	var latestSeen time.Time
	latestExtVer := ""
	for _, g := range root.config.ClientTokens {
		var seenPtr *time.Time
		connected := false
		reportedVer := g.Version
		if p := root.clientPresence[clientPresenceKey(g.ClientType, g.ClientID)]; p != nil {
			if !p.lastSeenAt.IsZero() {
				cp := p.lastSeenAt
				seenPtr = &cp
				connected = time.Since(p.lastSeenAt) < 5*time.Minute
				if p.lastSeenAt.After(latestSeen) {
					latestSeen = p.lastSeenAt
					if p.reportedVersion != "" {
						latestExtVer = p.reportedVersion
					}
				}
			}
			if p.reportedVersion != "" {
				reportedVer = p.reportedVersion
			}
		}
		item := map[string]any{
			"id":               g.ID,
			"client_type":      g.ClientType,
			"client_id":        g.ClientID,
			"label":            g.Label,
			"version":          g.Version,
			"created_at":       g.CreatedAt,
			"connected_recent": connected,
			"last_seen_at":     seenPtr,
			"reported_version": reportedVer,
		}
		if g.ClientType == clientTypeBrowserExtension {
			item["extension_id"] = g.ClientID
		}
		grants = append(grants, item)
	}
	dir := root.extensionInstallDir
	pluginMode := root.pluginMode
	bundleVer := root.extensionBundleVer
	root.mu.Unlock()
	if dir == "" {
		if pluginMode {
			dir = ""
		} else {
			dir = resolveExtensionInstallDir(root.dataDir)
		}
	}
	if bundleVer == "" {
		bundleVer = strings.TrimPrefix(Version, "v")
	}
	var seenPtr *time.Time
	if !latestSeen.IsZero() {
		cp := latestSeen
		seenPtr = &cp
	}
	out := map[string]any{
		"directory":        dir,
		"bundle_version":   bundleVer,
		"paired":           len(grants) > 0,
		"connected_recent": !latestSeen.IsZero() && time.Since(latestSeen) < 5*time.Minute,
		"last_seen_at":     seenPtr,
		"reported_version": latestExtVer,
		"grants":           grants,
	}
	if includePending {
		out["pending_pairings"] = pending
	}
	return out
}
