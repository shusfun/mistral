package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"math/big"
	"strings"
	"time"
)

const (
	ClientTypeBrowserExtension = "browser_extension"
	ClientTypeT3PowerTools     = "t3_powertools"

	ScopeStatus    = "status"
	ScopeTranslate = "translate"
	ScopeEvents    = "events"
	ScopeRevise    = "revise"
	ScopeSelf      = "self"

	StatusActive   = "active"
	StatusExpired  = "expired"
	StatusRevoked  = "revoked"
	StatusReplaced = "replaced"

	// end_reason
	EndUser         = "user"
	EndCLI          = "cli"
	EndClientLogout = "client_logout"
	EndIdle         = "idle"
	EndReplaced     = "replaced"
	EndRevokeAll    = "revoke_all"

	// event kind
	EventAuthorized   = "authorized"
	EventReauthorized = "reauthorized"
	EventRevoked      = "revoked"
	EventExpired      = "expired"
	EventRejected     = "rejected"
	EventReplaced     = "replaced"

	LastUsedPersistInterval = 15 * time.Minute
	MaxEvents               = 500
	EndedRetention          = 30 * 24 * time.Hour

	tokenPrefix     = "mst_"
	tokenBodyLen    = 43
	grantIDPrefix   = "g_"
	grantIDBodyLen  = 10
	grantIDAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
	defaultIdleDays = 90
	policyNever     = "never"
	policyIdle30d   = "idle:30d"
	policyIdle90d   = "idle:90d"
	policyIdle180d  = "idle:180d"
	metaKeyIdleDays = "idle_days"
)

var (
	ErrInvalidToken  = errors.New("invalid_token")
	ErrTokenExpired  = errors.New("token_expired")
	ErrTokenRevoked  = errors.New("token_revoked")
	ErrNotFound      = errors.New("client_not_found")
	ErrInvalidPolicy = errors.New("invalid_policy")
)

// NewToken generates "mst_" + base62(32 random bytes) left-padded with '0' to 43 chars.
func NewToken(r io.Reader) (string, error) {
	if r == nil {
		r = rand.Reader
	}
	var buf [32]byte
	if _, err := io.ReadFull(r, buf[:]); err != nil {
		return "", err
	}
	encoded := new(big.Int).SetBytes(buf[:]).Text(62)
	if len(encoded) < tokenBodyLen {
		encoded = strings.Repeat("0", tokenBodyLen-len(encoded)) + encoded
	}
	return tokenPrefix + encoded, nil
}

func newGrantID(r io.Reader) (string, error) {
	if r == nil {
		r = rand.Reader
	}
	const alphabetLen = len(grantIDAlphabet) // 36
	const limit = 256 - (256 % alphabetLen)  // 252, eliminates modulo bias
	var out [grantIDBodyLen]byte
	var one [1]byte
	for i := 0; i < grantIDBodyLen; {
		if _, err := io.ReadFull(r, one[:]); err != nil {
			return "", err
		}
		b := int(one[0])
		if b >= limit {
			continue
		}
		out[i] = grantIDAlphabet[b%alphabetLen]
		i++
	}
	return grantIDPrefix + string(out[:]), nil
}

// HashToken returns lowercase hex(sha256(token)).
func HashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// TokenHint returns "mst_…" + last 4 characters of token (same rule for legacy 64-hex tokens).
func TokenHint(token string) string {
	if len(token) <= 4 {
		return tokenPrefix + "…" + token
	}
	return tokenPrefix + "…" + token[len(token)-4:]
}

// ScopesFor returns a fresh copy of the default scope list for the client type.
func ScopesFor(clientType string) []string {
	switch clientType {
	case ClientTypeBrowserExtension:
		return []string{ScopeStatus, ScopeTranslate, ScopeEvents, ScopeRevise, ScopeSelf}
	case ClientTypeT3PowerTools:
		return []string{ScopeStatus, ScopeTranslate, ScopeEvents, ScopeSelf}
	default:
		return nil
	}
}

// RequiredScope maps an exact HTTP method and path to its required scope.
func RequiredScope(method, path string) (string, bool) {
	switch method + " " + path {
	case "GET /healthz",
		"GET /api/v1/status",
		"GET /api/v1/capabilities",
		"POST /api/v1/capabilities",
		"POST /api/v1/extension/heartbeat",
		"POST /api/v1/manager/show":
		return ScopeStatus, true
	case "POST /api/v1/translate",
		"POST /api/v1/translate/lookup",
		"POST /api/v1/translate/stream",
		"POST /api/v1/translate/priority":
		return ScopeTranslate, true
	case "GET /api/v1/events":
		return ScopeEvents, true
	case "GET /api/v1/revisions",
		"POST /api/v1/revisions",
		"GET /api/v1/revisions/history":
		return ScopeRevise, true
	case "POST /api/v1/client/logout":
		return ScopeSelf, true
	default:
		return "", false
	}
}

// HasScope reports whether g includes scope.
func HasScope(g Grant, scope string) bool {
	if scope == "" {
		return false
	}
	for _, s := range g.Scopes {
		if s == scope {
			return true
		}
	}
	return false
}

// PolicyForDays converts idle days (30, 90, 180, or 0 for never) to its stored policy string.
func PolicyForDays(days int) (string, error) {
	switch days {
	case 0:
		return policyNever, nil
	case 30:
		return policyIdle30d, nil
	case 90:
		return policyIdle90d, nil
	case 180:
		return policyIdle180d, nil
	default:
		return "", ErrInvalidPolicy
	}
}

func parsePolicyDays(policy string) (days int, never bool, err error) {
	switch policy {
	case policyNever:
		return 0, true, nil
	case policyIdle30d:
		return 30, false, nil
	case policyIdle90d:
		return 90, false, nil
	case policyIdle180d:
		return 180, false, nil
	default:
		return 0, false, ErrInvalidPolicy
	}
}

func idleAnchor(g Grant) time.Time {
	anchor := g.FirstAuthorizedAt
	if g.MigratedAt != nil && g.MigratedAt.After(anchor) {
		anchor = *g.MigratedAt
	}
	if g.LastReauthorizedAt != nil && g.LastReauthorizedAt.After(anchor) {
		anchor = *g.LastReauthorizedAt
	}
	if g.LastUsedAt != nil && g.LastUsedAt.After(anchor) {
		anchor = *g.LastUsedAt
	}
	return anchor
}

// ExpiresAt returns the idle expiration instant for g, or nil for "never".
func ExpiresAt(g Grant) *time.Time {
	days, never, err := parsePolicyDays(g.ExpiresPolicy)
	if never {
		return nil
	}
	if err != nil {
		days = defaultIdleDays
	}
	exp := idleAnchor(g).Add(time.Duration(days) * 24 * time.Hour)
	return &exp
}
