package app

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	clientAPIVersion           = 1
	minClientAPIVersion        = 1
	clientTypeBrowserExtension = "browser_extension"
	clientTypeT3PowerTools     = "t3_powertools"
)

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
	RequestID   string    `json:"request_id"`
	Code        string    `json:"code"`
	ClientType  string    `json:"client_type"`
	ClientID    string    `json:"client_id"`
	ClientLabel string    `json:"client_label,omitempty"`
	ExtensionID string    `json:"extension_id,omitempty"`
	Version     string    `json:"version,omitempty"`
	Status      string    `json:"status"` // "pending" | "approved" | "rejected"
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
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return "", false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "chrome-extension" || u.Host == "" {
		return "", false
	}
	return strings.ToLower(strings.TrimSpace(u.Host)), true
}

var extensionAllowedRoutes = map[string]bool{
	"/healthz":                    true,
	"/api/v1/status":              true,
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
	root.mu.Lock()
	if root.clientPresence == nil {
		root.clientPresence = make(map[string]*clientPresenceEntry)
	}
	entry := root.clientPresence[key]
	if entry == nil {
		entry = &clientPresenceEntry{}
		root.clientPresence[key] = entry
	}
	entry.lastSeenAt = now
	if v := strings.TrimSpace(version); v != "" {
		entry.reportedVersion = v
	}
	root.mu.Unlock()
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

func (a *App) authorizedExtensionToken(r *http.Request, bearer string) bool {
	if bearer == "" || !extensionAllowedRoutes[r.URL.Path] {
		return false
	}
	g, ok := a.findClientGrantByBearer(r, bearer)
	if !ok {
		return false
	}
	a.recordClientSeen(g.ClientType, g.ClientID, "")
	return true
}

func (a *App) prunePairingsLocked() {
	now := time.Now().UTC()
	for id, t := range a.pendingPairings {
		if now.After(t.ExpiresAt) {
			delete(a.pendingPairings, id)
		}
	}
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
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024)).Decode(&body)

	clientType := strings.TrimSpace(strings.ToLower(body.ClientType))
	if clientType == "" {
		clientType = clientTypeBrowserExtension
	}
	var clientID string
	switch clientType {
	case clientTypeBrowserExtension:
		if hasExtOrigin {
			clientID = extID
		} else {
			clientID = strings.ToLower(strings.TrimSpace(body.ClientID))
			if clientID == "" {
				clientID = strings.ToLower(strings.TrimSpace(body.ExtensionID))
			}
		}
		if clientID == "" || !root.allowedExtensionID(clientID) {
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

	root.pairingMu.Lock()
	if root.pendingPairings == nil {
		root.pendingPairings = make(map[string]*PairingTicket)
	}
	root.prunePairingsLocked()
	var ticket *PairingTicket
	for _, existing := range root.pendingPairings {
		if existing.ClientType == clientType && existing.ClientID == clientID && existing.Status == "pending" {
			ticket = existing
			if version != "" {
				ticket.Version = version
			}
			if clientLabel != "" {
				ticket.ClientLabel = clientLabel
			}
			break
		}
	}
	now := time.Now().UTC()
	if ticket == nil {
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
	}
	resp := map[string]any{
		"request_id": ticket.RequestID,
		"code":       ticket.Code,
		"status":     ticket.Status,
		"expires_at": ticket.ExpiresAt,
	}
	root.pairingMu.Unlock()

	root.recordClientSeen(clientType, clientID, version)
	root.mu.Lock()
	d := root.desktop
	root.mu.Unlock()
	if d != nil {
		d.Show()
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
	if decode(r, &body) != nil || strings.TrimSpace(body.RequestID) == "" {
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
	cType := t.ClientType
	if cType == "" {
		cType = clientTypeBrowserExtension
	}
	cID := t.ClientID
	if cID == "" {
		cID = t.ExtensionID
	}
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
		if !(existing.ClientType == grant.ClientType && strings.EqualFold(existing.ClientID, grant.ClientID)) {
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
	if decode(r, &body) != nil || strings.TrimSpace(body.RequestID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	root.pairingMu.Lock()
	if t, ok := root.pendingPairings[strings.TrimSpace(body.RequestID)]; ok {
		t.Status = "rejected"
	}
	root.pairingMu.Unlock()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) extensionPairRevoke(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var body struct {
		ID string `json:"id"`
	}
	if decode(r, &body) != nil || strings.TrimSpace(body.ID) == "" {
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
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body)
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
	root := a.root()
	root.pairingMu.Lock()
	root.prunePairingsLocked()
	pending := make([]PairingTicket, 0, len(root.pendingPairings))
	for _, t := range root.pendingPairings {
		if t.Status == "pending" {
			pending = append(pending, *t)
		}
	}
	root.pairingMu.Unlock()
	sort.Slice(pending, func(i, j int) bool { return pending[i].CreatedAt.Before(pending[j].CreatedAt) })

	root.mu.Lock()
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
	bundleVer := root.extensionBundleVer
	root.mu.Unlock()
	if dir == "" {
		dir = resolveExtensionInstallDir(root.dataDir)
	}
	if bundleVer == "" {
		bundleVer = strings.TrimPrefix(Version, "v")
	}
	var seenPtr *time.Time
	if !latestSeen.IsZero() {
		cp := latestSeen
		seenPtr = &cp
	}
	return map[string]any{
		"directory":        dir,
		"bundle_version":   bundleVer,
		"paired":           len(grants) > 0,
		"connected_recent": !latestSeen.IsZero() && time.Since(latestSeen) < 5*time.Minute,
		"last_seen_at":     seenPtr,
		"reported_version": latestExtVer,
		"grants":           grants,
		"pending_pairings": pending,
	}
}
