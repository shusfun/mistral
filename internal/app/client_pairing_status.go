package app

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/shusfun/mistral/internal/auth"
)

type requestAuthSlotContextKey struct{}

type requestAuthSlot struct {
	checked bool
	grant   auth.Grant
	ok      bool
	authErr error
}

var clientAuthenticateCallsForTest atomic.Int64

func withRequestAuthSlot(ctx context.Context) context.Context {
	return context.WithValue(ctx, requestAuthSlotContextKey{}, &requestAuthSlot{})
}

func requestAuthSlotFromRequest(r *http.Request) *requestAuthSlot {
	if r == nil {
		return nil
	}
	slot, _ := r.Context().Value(requestAuthSlotContextKey{}).(*requestAuthSlot)
	return slot
}

// clientGrantFromRequest returns the grant that authenticated r (set by auth()/authIdentity); false for admin/unauthenticated.
func (a *App) clientGrantFromRequest(r *http.Request) (auth.Grant, bool) {
	slot := requestAuthSlotFromRequest(r)
	if slot == nil || !slot.checked || !slot.ok {
		return auth.Grant{}, false
	}
	return slot.grant, true
}

func (a *App) authenticateClientBearer(r *http.Request, bearer string) (auth.Grant, error) {
	if bearer == "" {
		return auth.Grant{}, auth.ErrInvalidToken
	}
	if slot := requestAuthSlotFromRequest(r); slot != nil && slot.checked {
		if !slot.ok {
			return auth.Grant{}, slot.authErr
		}
		return slot.grant, nil
	}
	st := a.clientAuth()
	if st == nil {
		return auth.Grant{}, auth.ErrInvalidToken
	}
	clientAuthenticateCallsForTest.Add(1)
	rawOrigin := strings.TrimSpace(r.Header.Get("Origin"))
	extID, hasExtOrigin := parseExtensionOriginID(r)
	// Origin 校验放进 accept：在刷新 last_used 之前执行，被拒请求不续期。
	g, err := st.Authenticate(bearer, peerExe(r), func(g auth.Grant) error {
		if g.ClientType == clientTypeT3PowerTools {
			if rawOrigin != "" {
				return auth.ErrInvalidToken
			}
			return nil
		}
		if enforceExtensionOrigin || rawOrigin != "" {
			if !hasExtOrigin || !a.allowedExtensionID(extID) || !strings.EqualFold(g.ClientID, extID) {
				return auth.ErrInvalidToken
			}
		}
		return nil
	})
	if slot := requestAuthSlotFromRequest(r); slot != nil {
		slot.checked = true
		if err != nil {
			slot.ok = false
			slot.authErr = err
			slot.grant = auth.Grant{}
		} else {
			slot.ok = true
			slot.authErr = nil
			slot.grant = g
		}
	}
	if err != nil {
		return auth.Grant{}, err
	}
	return g, nil
}

func (a *App) importLegacyClientGrants(legacy []legacyClientGrant) error {
	if len(legacy) == 0 {
		return nil
	}
	st := a.clientAuth()
	if st == nil {
		return auth.ErrInvalidToken
	}
	items := make([]auth.LegacyGrant, 0, len(legacy))
	for _, g := range legacy {
		if g.Token == "" || isProtectedSecretRef(g.Token) {
			continue
		}
		items = append(items, auth.LegacyGrant{
			ID:         g.ID,
			ClientType: g.ClientType,
			ClientID:   g.ClientID,
			Token:      g.Token,
			Label:      g.Label,
			Version:    g.Version,
			CreatedAt:  g.CreatedAt,
		})
	}
	if len(items) == 0 {
		return nil
	}
	_, err := st.ImportLegacy(items)
	return err
}

func (a *App) recordClientSeen(grantID, version string) {
	if grantID == "" {
		return
	}
	root := a.root()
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
	entry := root.clientPresence[grantID]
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
		root.clientPresence[grantID] = entry
		dirty = true
	} else if entry.lastSeenAt.IsZero() || now.Sub(entry.lastSeenAt) >= clientPresenceOnlineWindow {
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

func (a *App) clientOnline(grantID string) bool {
	if grantID == "" {
		return false
	}
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	p := root.clientPresence[grantID]
	return p != nil && !p.lastSeenAt.IsZero() && time.Since(p.lastSeenAt) < clientPresenceOnlineWindow
}

func (a *App) clientReportedVersion(grantID string) string {
	if grantID == "" {
		return ""
	}
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	if p := root.clientPresence[grantID]; p != nil {
		return p.reportedVersion
	}
	return ""
}

func (a *App) clientGrantLabels() map[string]string {
	st := a.clientAuth()
	if st == nil {
		return map[string]string{}
	}
	all := st.List("all")
	labels := make(map[string]string, len(all))
	for _, g := range all {
		name := g.DisplayName
		if name == "" {
			name = g.Label
		}
		if name != "" {
			labels[clientPresenceKey(g.ClientType, g.ClientID)] = name
		}
	}
	return labels
}

func (a *App) onClientGrantEnded(g auth.Grant) {
	root := a.root()
	root.mu.Lock()
	delete(root.clientPresence, g.ID)
	root.mu.Unlock()
	root.closeGrantSSE(g.ID)
	root.notifyEventSubscribers()
}

func (a *App) PendingPairing(requestID string) (PairingTicket, bool) {
	if requestID == "" {
		return PairingTicket{}, false
	}
	root := a.root()
	root.pairingMu.Lock()
	root.prunePairingsLocked()
	now := time.Now().UTC()
	t, ok := root.pendingPairings[requestID]
	if !ok || t.Status != "pending" || !now.Before(t.ExpiresAt) {
		root.pairingMu.Unlock()
		return PairingTicket{}, false
	}
	out := *t
	out.Requester.SignerValid = cloneOptionalBool(t.Requester.SignerValid)
	root.pairingMu.Unlock()
	if st := root.clientAuth(); st != nil {
		if active, found := st.ActiveFor(out.grantKey()); found {
			out.Reauthorize = true
			out.PreviousLastUsedAt = active.LastUsedAt
		}
	}
	return out, true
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
		now := time.Now().UTC()
		pending = make([]PairingTicket, 0, len(root.pendingPairings))
		for _, t := range root.pendingPairings {
			if t.Status == "pending" && now.Before(t.ExpiresAt) {
				cp := *t
				cp.Requester.SignerValid = cloneOptionalBool(t.Requester.SignerValid)
				pending = append(pending, cp)
			}
		}
		root.pairingMu.Unlock()
		sort.Slice(pending, func(i, j int) bool { return pending[i].CreatedAt.Before(pending[j].CreatedAt) })
	}

	st := root.clientAuth()
	var activeGrants []auth.Grant
	if st != nil {
		activeGrants = st.List("active")
		for i := range pending {
			if active, found := st.ActiveFor(pending[i].grantKey()); found {
				pending[i].Reauthorize = true
				pending[i].PreviousLastUsedAt = active.LastUsedAt
			} else {
				pending[i].Reauthorize = false
				pending[i].PreviousLastUsedAt = nil
			}
		}
	}

	root.mu.Lock()
	grants := make([]map[string]any, 0, len(activeGrants))
	var latestSeen time.Time
	latestExtVer := ""
	for _, g := range activeGrants {
		online := false
		reportedVer := g.ClientVersion
		if p := root.clientPresence[g.ID]; p != nil {
			if !p.lastSeenAt.IsZero() {
				online = time.Since(p.lastSeenAt) < clientPresenceOnlineWindow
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
		displayName := g.DisplayName
		if displayName == "" {
			displayName = g.Label
		}
		var lastUsedAt any
		if g.LastUsedAt != nil {
			lastUsedAt = g.LastUsedAt.UTC().Format(time.RFC3339)
		}
		grants = append(grants, map[string]any{
			"id":             g.ID,
			"client_type":    g.ClientType,
			"display_name":   displayName,
			"client_version": reportedVer,
			"online":         online,
			"last_used_at":   lastUsedAt,
			"status":         g.Status,
		})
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
		"connected_recent": !latestSeen.IsZero() && time.Since(latestSeen) < clientPresenceOnlineWindow,
		"last_seen_at":     seenPtr,
		"reported_version": latestExtVer,
		"grants":           grants,
	}
	if includePending {
		out["pending_pairings"] = pending
	}
	return out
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
			"status":                 "approved",
			"token":                  tok,
			"extension_version":      root.ExtensionBundleVersion(),
			"manager_version":        Version,
			"api_version":            clientAPIVersion,
			"min_client_api_version": minClientAPIVersion,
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
	if t.Status != "pending" || t.approving {
		root.pairingMu.Unlock()
		fail(w, 409, "pairing_not_pending")
		return
	}
	t.Status = "rejected"
	cType, cID := t.grantKey()
	root.pairingMu.Unlock()
	if st := root.clientAuth(); st != nil {
		_ = st.LogEvent("", auth.EventRejected, cType+":"+cID)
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
	if g, ok := root.clientGrantFromRequest(r); ok {
		root.recordClientSeen(g.ID, body.Version)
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
		"features":               serverFeatures(),
	})
}
