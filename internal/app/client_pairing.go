package app

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/auth"
)

const (
	ClientAPIVersion           = 1
	clientAPIVersion           = ClientAPIVersion
	minClientAPIVersion        = 1
	clientTypeBrowserExtension = auth.ClientTypeBrowserExtension
	clientTypeT3PowerTools     = auth.ClientTypeT3PowerTools
	maxClientLabelRunes        = 120
	maxClientVersionRunes      = 64
	maxPendingPairings         = 8
	maxPendingPairingsPerExe   = 1
	maxClientPresenceEntries   = 128
	clientPresenceOnlineWindow = 5 * time.Minute
	clientPresenceTTL          = 24 * time.Hour
	pairPopupCooldown          = 30 * time.Second
	pairRateWindow             = time.Minute
	maxPairRequestsPerClient   = 6
	maxPairRequestsPerExe      = 6
	maxPairRequestsGlobal      = 30
	// D5: require chrome-extension://<id> Origin on extension requests; pending real-device confirmation.
	enforceExtensionOrigin = true
)

type pairRateState struct {
	globalTimes  []time.Time
	clientTimes  map[string][]time.Time
	exeTimes     map[string][]time.Time
	lastNotified map[string]time.Time
}

// Caller holds pairingMu on the root App.
func (a *App) ensurePairRateLocked() *pairRateState {
	if a.pairRate == nil {
		a.pairRate = &pairRateState{
			clientTimes:  make(map[string][]time.Time),
			exeTimes:     make(map[string][]time.Time),
			lastNotified: make(map[string]time.Time),
		}
	}
	if a.pairRate.exeTimes == nil {
		a.pairRate.exeTimes = make(map[string][]time.Time)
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

type clientPresenceEntry struct {
	lastSeenAt      time.Time
	reportedVersion string
}

// PairingRequester records the local process metadata captured for a pairing request.
type PairingRequester struct {
	Exe         string `json:"exe"`
	Signer      string `json:"signer"`
	SignerValid *bool  `json:"signer_valid"`
	ParentExe   string `json:"parent_exe"`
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
	// ticket would replace an existing active grant for the same client_type+client_id.
	Reauthorize        bool             `json:"reauthorize"`
	Requester          PairingRequester `json:"requester"`
	PreviousLastUsedAt *time.Time       `json:"previous_last_used_at"`
	IssuedToken        string           `json:"-"`
	CreatedAt          time.Time        `json:"created_at"`
	ExpiresAt          time.Time        `json:"expires_at"`
	approving          bool
}

func randomSixDigitCode() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(900000))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%06d", n.Int64()+100000), nil
}

func randomHexToken(byteLen int) (string, error) {
	buf := make([]byte, byteLen)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func parseExtensionOriginID(r *http.Request) (string, bool) {
	origin := r.Header.Get("Origin")
	u, ok := parseStrictOrigin(origin)
	if !ok || u.Scheme != "chrome-extension" || u.Host == "" {
		return "", false
	}
	return strings.ToLower(strings.TrimSpace(u.Host)), true
}

func clientPresenceKey(clientType, clientID string) string {
	return clientType + ":" + strings.ToLower(strings.TrimSpace(clientID))
}

func (a *App) prunePairingsLocked() {
	now := time.Now().UTC()
	for id, t := range a.pendingPairings {
		if !now.Before(t.ExpiresAt) {
			delete(a.pendingPairings, id)
		}
	}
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

func retryAfterSeconds(until, now time.Time) int {
	secs := int(until.Sub(now).Seconds()) + 1
	if secs < 1 {
		return 1
	}
	return secs
}

func writeRateLimited(w http.ResponseWriter, code string, retrySecs int) {
	if retrySecs < 1 {
		retrySecs = 1
	}
	w.Header().Set("Retry-After", strconv.Itoa(retrySecs))
	fail(w, 429, code)
}

func cloneOptionalBool(b *bool) *bool {
	if b == nil {
		return nil
	}
	v := *b
	return &v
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

	// Capture peer process info outside pairingMu (signature verification can take 20-80ms).
	pInfo := peerInfo(r)
	exeKey := ""
	if pInfo.Known && pInfo.Exe != "" {
		exeKey = strings.ToLower(pInfo.Exe)
	}
	requester := PairingRequester{
		Exe:         pInfo.Exe,
		Signer:      pInfo.Signer,
		SignerValid: cloneOptionalBool(pInfo.SignerValid),
		ParentExe:   pInfo.ParentExe,
	}

	now := time.Now().UTC()
	cutoff := now.Add(-pairRateWindow)
	clientKey := clientPresenceKey(clientType, clientID)

	root.pairingMu.Lock()
	rate := root.ensurePairRateLocked()
	rate.globalTimes = pruneTimes(rate.globalTimes, cutoff)
	for k, ts := range rate.clientTimes {
		if pruned := pruneTimes(ts, cutoff); len(pruned) == 0 {
			delete(rate.clientTimes, k)
		} else {
			rate.clientTimes[k] = pruned
		}
	}
	for k, ts := range rate.exeTimes {
		if pruned := pruneTimes(ts, cutoff); len(pruned) == 0 {
			delete(rate.exeTimes, k)
		} else {
			rate.exeTimes[k] = pruned
		}
	}
	for k, t := range rate.lastNotified {
		if t.Before(now.Add(-10 * time.Minute)) {
			delete(rate.lastNotified, k)
		}
	}
	if root.pendingPairings == nil {
		root.pendingPairings = make(map[string]*PairingTicket)
	}
	root.prunePairingsLocked()

	var ticket *PairingTicket
	pendingCount := 0
	var earliestExpiry time.Time
	exePendingCount := 0
	var exeEarliestExpiry time.Time
	for _, existing := range root.pendingPairings {
		if existing.Status != "pending" {
			continue
		}
		pendingCount++
		if earliestExpiry.IsZero() || existing.ExpiresAt.Before(earliestExpiry) {
			earliestExpiry = existing.ExpiresAt
		}
		if exeKey != "" && strings.ToLower(existing.Requester.Exe) == exeKey {
			exePendingCount++
			if exeEarliestExpiry.IsZero() || existing.ExpiresAt.Before(exeEarliestExpiry) {
				exeEarliestExpiry = existing.ExpiresAt
			}
		}
		if existing.ClientType == clientType && existing.ClientID == clientID {
			ticket = existing
			if version != "" {
				ticket.Version = version
			}
			if clientLabel != "" {
				ticket.ClientLabel = clientLabel
			}
			if ticket.Requester.Exe == "" && requester.Exe != "" {
				ticket.Requester = requester
			}
		}
	}

	created := false
	shouldNotify := false
	if ticket == nil {
		if pendingCount >= maxPendingPairings {
			retry := retryAfterSeconds(earliestExpiry, now)
			root.pairingMu.Unlock()
			writeRateLimited(w, "too_many_pending_pairings", retry)
			return
		}
		if exeKey != "" && exePendingCount >= maxPendingPairingsPerExe {
			retry := retryAfterSeconds(exeEarliestExpiry, now)
			root.pairingMu.Unlock()
			writeRateLimited(w, "too_many_pending_pairings", retry)
			return
		}
		if len(rate.globalTimes) >= maxPairRequestsGlobal {
			retry := retryAfterSeconds(rate.globalTimes[0].Add(pairRateWindow), now)
			root.pairingMu.Unlock()
			writeRateLimited(w, "rate_limited", retry)
			return
		}
		ct := rate.clientTimes[clientKey]
		if len(ct) >= maxPairRequestsPerClient {
			retry := retryAfterSeconds(ct[0].Add(pairRateWindow), now)
			root.pairingMu.Unlock()
			writeRateLimited(w, "rate_limited", retry)
			return
		}
		var et []time.Time
		if exeKey != "" {
			et = rate.exeTimes[exeKey]
			if len(et) >= maxPairRequestsPerExe {
				retry := retryAfterSeconds(et[0].Add(pairRateWindow), now)
				root.pairingMu.Unlock()
				writeRateLimited(w, "rate_limited", retry)
				return
			}
		}
		reqID, reqErr := randomHexToken(12)
		if reqErr != nil {
			root.pairingMu.Unlock()
			fail(w, 500, "internal_error")
			return
		}
		code, codeErr := randomSixDigitCode()
		if codeErr != nil {
			root.pairingMu.Unlock()
			fail(w, 500, "internal_error")
			return
		}
		rate.globalTimes = append(rate.globalTimes, now)
		rate.clientTimes[clientKey] = append(ct, now)
		if exeKey != "" {
			rate.exeTimes[exeKey] = append(et, now)
		}
		ticket = &PairingTicket{
			RequestID:   reqID,
			Code:        code,
			ClientType:  clientType,
			ClientID:    clientID,
			ClientLabel: clientLabel,
			Version:     version,
			Status:      "pending",
			Requester:   requester,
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

func (a *App) extensionPairApprove(w http.ResponseWriter, r *http.Request) {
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
	st := root.clientAuth()
	if st == nil {
		fail(w, 500, "auth_store_unavailable")
		return
	}
	root.pairingMu.Lock()
	root.prunePairingsLocked()
	t, ok := root.pendingPairings[reqID]
	if !ok || t.Status != "pending" {
		root.pairingMu.Unlock()
		fail(w, 404, "pairing_not_found")
		return
	}
	if t.approving {
		root.pairingMu.Unlock()
		fail(w, 409, "pairing_in_progress")
		return
	}
	t.approving = true
	cType, cID := t.grantKey()
	issueReq := auth.IssueRequest{
		ClientType:          cType,
		ClientID:            cID,
		Label:               safeGrantLabel(cType, cID, t.ClientLabel),
		ClientVersion:       t.Version,
		ApprovedExe:         t.Requester.Exe,
		ApprovedSigner:      t.Requester.Signer,
		ApprovedSignerValid: cloneOptionalBool(t.Requester.SignerValid),
		ApprovedParent:      t.Requester.ParentExe,
	}
	root.pairingMu.Unlock()

	newToken, grant, err := st.Issue(issueReq)

	root.pairingMu.Lock()
	if cur, exists := root.pendingPairings[reqID]; exists && cur == t {
		cur.approving = false
		if err == nil {
			cur.Status = "approved"
			cur.IssuedToken = newToken
		}
	}
	root.pairingMu.Unlock()

	if err != nil {
		fail(w, 500, "auth_write_failed")
		return
	}
	root.recordClientSeen(grant.ID, grant.ClientVersion)
	root.notifyEventSubscribers()
	writeJSON(w, 200, map[string]any{"ok": true, "grant_id": grant.ID})
}
