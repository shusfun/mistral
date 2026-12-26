package app

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/safefs"
)

type legacyClientGrant struct {
	ID         string    `json:"id"`
	ClientType string    `json:"client_type"`
	ClientID   string    `json:"client_id"`
	Token      string    `json:"token"`
	Label      string    `json:"label,omitempty"`
	Version    string    `json:"version,omitempty"`
	CreatedAt  time.Time `json:"created_at"`
}

const (
	secretsFileName                = "secrets.json"
	secretsSchemaVersion           = 1
	secretsSchemaVersionStandalone = 1
	secretsSchemaVersionPlugin     = 2
)

type persistedSecrets struct {
	Schema       int                 `json:"schema"`
	Token        string              `json:"token"`
	ChannelKeys  map[string]string   `json:"channel_keys,omitempty"`
	ClientTokens []legacyClientGrant `json:"client_tokens,omitempty"`
}

type secretFieldPresence struct {
	token        bool
	channelKeys  bool
	clientTokens bool
}

func (p secretFieldPresence) any() bool {
	return p.token || p.channelKeys || p.clientTokens
}

type loadedSecrets struct {
	data             persistedSecrets
	schema           int
	presence         secretFieldPresence
	recovery         credentialRecovery
	migrated         bool
	hasPendingLegacy bool
	pendingLegacy    persistedSecrets
	pendingMask      secretFieldPresence
	oldKeychainRefs  []legacyKeychainRef
}

func parseSecretPresence(raw map[string]json.RawMessage) secretFieldPresence {
	var p secretFieldPresence
	if raw == nil {
		return p
	}
	_, p.token = raw["token"]
	_, p.channelKeys = raw["channel_keys"]
	_, p.clientTokens = raw["client_tokens"]
	return p
}

func unprotectSecretFields(in persistedSecrets, presence secretFieldPresence, pluginMode bool) (persistedSecrets, credentialRecovery, bool, []legacyKeychainRef) {
	out := persistedSecrets{Schema: secretsSchemaForMode(pluginMode)}
	var rec credentialRecovery
	var oldRefs []legacyKeychainRef
	migrated := false
	hooks := getCredentialHooks()

	noteReset := func(field string, cause error) {
		rec.reset = true
		if rec.reason == "" {
			rec.reason = cause.Error()
		}
		slog.Warn("credentials.unreadable_reset", "field", field, "reason", cause.Error(), "plugin_mode", pluginMode)
	}
	noteTransient := func(field, ref string, cause error) {
		rec.transient = true
		if rec.pendingReason == "" {
			rec.pendingReason = pendingReasonForCredentialError(cause, ref)
		}
		slog.Warn("credentials.transient_unreadable", "field", field, "reason", cause.Error(), "plugin_mode", pluginMode)
	}
	unprotectOne := func(field, rawVal string) (string, bool) {
		if pluginMode && isProtectedSecretRef(rawVal) {
			return "", false
		}
		val, mig, oldRef, err := resolveProtectedRef(rawVal, pluginMode, hooks)
		if err != nil {
			if isTransientCredentialError(err) {
				noteTransient(field, rawVal, err)
				return rawVal, true
			}
			noteReset(field, err)
			return "", false
		}
		if mig {
			migrated = true
		}
		if oldRef != nil {
			oldRefs = append(oldRefs, *oldRef)
		}
		return val, true
	}

	if presence.token {
		out.Token, _ = unprotectOne("token", in.Token)
	}
	if presence.channelKeys && len(in.ChannelKeys) > 0 {
		out.ChannelKeys = make(map[string]string, len(in.ChannelKeys))
		for id, rawKey := range in.ChannelKeys {
			if rawKey == "" {
				continue
			}
			if val, keep := unprotectOne("channel_key:"+id, rawKey); keep && val != "" {
				out.ChannelKeys[id] = val
			}
		}
	}
	if presence.clientTokens {
		kept := make([]legacyClientGrant, 0, len(in.ClientTokens))
		for i := range in.ClientTokens {
			rawTok := in.ClientTokens[i].Token
			et, keep := unprotectOne("client_token", rawTok)
			if !keep {
				continue
			}
			if !pluginMode && strings.HasPrefix(rawTok, "keychain:") && !isProtectedSecretRef(et) {
				acct := strings.TrimPrefix(rawTok, "keychain:")
				if acct != "" {
					oldRefs = append(oldRefs, legacyKeychainRef{svc: standaloneKeychainService, account: acct})
				}
			}
			g := in.ClientTokens[i]
			g.Token = et
			kept = append(kept, g)
		}
		out.ClientTokens = kept
	}
	return out, rec, migrated, oldRefs
}

func loadSecretsFileDetailed(path string, pluginMode bool) (loadedSecrets, error) {
	var out loadedSecrets
	b, err := os.ReadFile(path)
	if err != nil {
		return out, err
	}
	if len(bytes.TrimSpace(b)) == 0 {
		return out, errors.New("secrets_file_empty")
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(b, &raw); err != nil {
		return out, err
	}
	var parsed persistedSecrets
	if err := json.Unmarshal(b, &parsed); err != nil {
		return out, err
	}
	if parsed.Schema != secretsSchemaVersionStandalone && parsed.Schema != secretsSchemaVersionPlugin {
		return out, fmt.Errorf("secrets_schema_unsupported: %d", parsed.Schema)
	}
	presence := parseSecretPresence(raw)
	out.schema = parsed.Schema
	out.presence = presence

	if pluginMode {
		pending, mask, hasPending := collectPendingRefs(parsed, presence)
		out.pendingLegacy = pending
		out.pendingMask = mask
		out.hasPendingLegacy = hasPending
		plain := persistedSecrets{Schema: secretsSchemaVersionPlugin}
		if presence.token && !isProtectedSecretRef(parsed.Token) {
			plain.Token = parsed.Token
		}
		if presence.channelKeys && len(parsed.ChannelKeys) > 0 {
			for id, key := range parsed.ChannelKeys {
				if key != "" && !isProtectedSecretRef(key) {
					if plain.ChannelKeys == nil {
						plain.ChannelKeys = map[string]string{}
					}
					plain.ChannelKeys[id] = key
				}
			}
		}
		if presence.clientTokens {
			kept := make([]legacyClientGrant, 0, len(parsed.ClientTokens))
			for _, g := range parsed.ClientTokens {
				if !isProtectedSecretRef(g.Token) {
					kept = append(kept, g)
				}
			}
			plain.ClientTokens = kept
		}
		out.data = plain
		if parsed.Schema != secretsSchemaVersionPlugin && !hasPending {
			out.migrated = true
		}
		return out, nil
	}

	unprot, rec, migrated, oldRefs := unprotectSecretFields(parsed, presence, false)
	out.data = unprot
	out.recovery = rec
	out.migrated = migrated
	out.oldKeychainRefs = oldRefs
	return out, nil
}

func loadSecretsTokenForConnect(dir string, pluginMode bool) (string, error) {
	secretsPath := filepath.Join(dir, secretsFileName)
	loaded, err := loadSecretsFileDetailed(secretsPath, pluginMode)
	if err != nil {
		loaded, err = loadSecretsFileDetailed(secretsPath+".bak", pluginMode)
		if err != nil {
			return "", err
		}
	}
	if loaded.data.Token == "" {
		return "", errors.New("invalid_token")
	}
	return loaded.data.Token, nil
}

func mergeSecretsWithLegacy(sec loadedSecrets, hasSec bool, legacy rawLegacySecrets, pluginMode bool) (merged persistedSecrets, rec credentialRecovery, migrated, filledFromLegacy bool, pending persistedSecrets, pendingMask secretFieldPresence, hasPending bool, oldRefs []legacyKeychainRef) {
	targetSchema := secretsSchemaForMode(pluginMode)
	merged = persistedSecrets{Schema: targetSchema}
	if hasSec {
		merged = sec.data
		merged.Schema = targetSchema
		rec = sec.recovery
		migrated = sec.migrated
		pending = sec.pendingLegacy
		pendingMask = sec.pendingMask
		hasPending = sec.hasPendingLegacy
		oldRefs = append(oldRefs, sec.oldKeychainRefs...)
	}

	var fallbackIn persistedSecrets
	var fallbackMask secretFieldPresence
	if (!hasSec || !sec.presence.token) && legacy.presence.token {
		fallbackIn.Token = legacy.data.Token
		fallbackMask.token = true
	}
	if !hasSec && legacy.presence.channelKeys {
		for id, key := range legacy.data.ChannelKeys {
			if fallbackIn.ChannelKeys == nil {
				fallbackIn.ChannelKeys = map[string]string{}
			}
			fallbackIn.ChannelKeys[id] = key
			fallbackMask.channelKeys = true
		}
	} else if hasSec && !sec.presence.channelKeys && legacy.presence.channelKeys {
		// If secrets.json exists with schema 1 and no channel_keys field, skip stale legacy state.json
		// only if secrets.json already declared another field (e.g. crash recovery after clearing keys).
		if !sec.presence.token && !sec.presence.clientTokens {
			for id, key := range legacy.data.ChannelKeys {
				if fallbackIn.ChannelKeys == nil {
					fallbackIn.ChannelKeys = map[string]string{}
				}
				fallbackIn.ChannelKeys[id] = key
				fallbackMask.channelKeys = true
			}
		}
	}
	if (!hasSec || !sec.presence.clientTokens) && legacy.presence.clientTokens {
		fallbackIn.ClientTokens = legacy.data.ClientTokens
		fallbackMask.clientTokens = true
	}
	if !fallbackMask.any() {
		return merged, rec, migrated, false, pending, pendingMask, hasPending, oldRefs
	}

	filledFromLegacy = true
	if pluginMode {
		fbPending, fbMask, fbHasPending := collectPendingRefs(fallbackIn, fallbackMask)
		if fbHasPending {
			hasPending = true
			if fbMask.token {
				pending.Token = fbPending.Token
				pendingMask.token = true
			}
			if fbMask.channelKeys {
				if pending.ChannelKeys == nil {
					pending.ChannelKeys = map[string]string{}
				}
				for id, key := range fbPending.ChannelKeys {
					pending.ChannelKeys[id] = key
				}
				pendingMask.channelKeys = true
			}
			if fbMask.clientTokens {
				pending.ClientTokens = append(pending.ClientTokens, fbPending.ClientTokens...)
				pendingMask.clientTokens = true
			}
		}
		if fallbackMask.token && !isProtectedSecretRef(fallbackIn.Token) {
			merged.Token = fallbackIn.Token
		}
		if fallbackMask.channelKeys {
			for id, key := range fallbackIn.ChannelKeys {
				if key != "" && !isProtectedSecretRef(key) {
					if merged.ChannelKeys == nil {
						merged.ChannelKeys = map[string]string{}
					}
					merged.ChannelKeys[id] = key
				}
			}
		}
		if fallbackMask.clientTokens {
			for _, g := range fallbackIn.ClientTokens {
				if !isProtectedSecretRef(g.Token) {
					merged.ClientTokens = append(merged.ClientTokens, g)
				}
			}
		}
		return merged, rec, migrated, filledFromLegacy, pending, pendingMask, hasPending, oldRefs
	}

	fb, fbRec, fbMig, fbOld := unprotectSecretFields(fallbackIn, fallbackMask, false)
	oldRefs = append(oldRefs, fbOld...)
	if fallbackMask.token {
		merged.Token = fb.Token
	}
	if fallbackMask.channelKeys && len(fb.ChannelKeys) > 0 {
		if merged.ChannelKeys == nil {
			merged.ChannelKeys = map[string]string{}
		}
		for id, key := range fb.ChannelKeys {
			merged.ChannelKeys[id] = key
		}
	}
	if fallbackMask.clientTokens {
		merged.ClientTokens = fb.ClientTokens
	}
	if fbRec.transient {
		rec.transient = true
		if rec.pendingReason == "" {
			rec.pendingReason = fbRec.pendingReason
		}
	}
	if fbRec.reset {
		rec.reset = true
		if rec.reason == "" {
			rec.reason = fbRec.reason
		}
	}
	if fbMig {
		migrated = true
	}
	return merged, rec, migrated, filledFromLegacy, pending, pendingMask, hasPending, oldRefs
}

func secretsFromConfig(cfg Config) persistedSecrets {
	var chanKeys map[string]string
	for _, ch := range cfg.Channels {
		if ch.ID != "" && ch.APIKey != "" {
			if chanKeys == nil {
				chanKeys = map[string]string{}
			}
			chanKeys[ch.ID] = ch.APIKey
		}
	}
	return persistedSecrets{
		Schema:      secretsSchemaVersion,
		Token:       cfg.Token,
		ChannelKeys: chanKeys,
	}
}

func secretsDigest(sec persistedSecrets) ([32]byte, error) {
	return secretsDigestForSchema(sec, secretsSchemaVersionStandalone)
}

func secretsDigestForSchema(sec persistedSecrets, schema int) ([32]byte, error) {
	sec.ClientTokens = nil
	if len(sec.ChannelKeys) == 0 {
		sec.ChannelKeys = nil
	}
	sec.Schema = schema
	b, err := json.Marshal(sec)
	if err != nil {
		return [32]byte{}, err
	}
	return sha256.Sum256(b), nil
}

func writeProtectedFileAtomic(target string, data []byte, backupValidJSON bool) error {
	tmp := fmt.Sprintf("%s.%s.tmp", target, randomToken()[:12])
	defer func() { _ = safefs.Remove(tmp) }()
	if err := writeSyncedFile(tmp, data, 0600); err != nil {
		return err
	}
	if err := restrictFileToCurrentUser(tmp); err != nil {
		return err
	}
	if backupValidJSON {
		if prev, readErr := os.ReadFile(target); readErr == nil && len(bytes.TrimSpace(prev)) > 0 {
			var check map[string]any
			if json.Unmarshal(prev, &check) == nil {
				bakTmp := fmt.Sprintf("%s.%s.bak.tmp", target, randomToken()[:12])
				if writeSyncedFile(bakTmp, prev, 0600) == nil && restrictFileToCurrentUser(bakTmp) == nil {
					_ = safefs.Rename(bakTmp, target+".bak")
				}
				_ = safefs.Remove(bakTmp)
			}
		}
	}
	return safefs.Rename(tmp, target)
}

func (a *App) saveSecretsLocked() error {
	a.mu.Lock()
	if a.secretsReadOnly {
		a.mu.Unlock()
		return nil
	}
	sec := secretsFromConfig(a.config)
	a.mu.Unlock()
	return a.saveSecretsForLocked(sec)
}

func (a *App) saveSecretsForLocked(sec persistedSecrets) error {
	a.mu.Lock()
	if a.secretsReadOnly {
		a.mu.Unlock()
		return nil
	}
	pluginMode := a.pluginMode
	prevHash := a.lastSecretsHash
	hasPrevHash := a.hasSecretsHash
	a.mu.Unlock()

	schema := secretsSchemaForMode(pluginMode)
	plainSum, err := secretsDigestForSchema(sec, schema)
	if err != nil {
		return err
	}
	if hasPrevHash && prevHash == plainSum {
		if _, statErr := os.Stat(a.secretsPath); statErr == nil {
			return nil
		}
	}

	var payload persistedSecrets
	if pluginMode {
		// Plugin mode persists plaintext fields protected by restrictive file permissions
		// and Berth ADR 0115 declarative destruction — zero keychain or DPAPI calls.
		payload = persistedSecrets{
			Schema:      secretsSchemaVersionPlugin,
			Token:       sec.Token,
			ChannelKeys: sec.ChannelKeys,
		}
	} else {
		hooks := getCredentialHooks()
		protTok, err := protectSecretForAccount(sec.Token, fixedKeychainAccountToken, false, hooks)
		if err != nil {
			return err
		}
		var protChanKeys map[string]string
		if len(sec.ChannelKeys) > 0 {
			protChanKeys = make(map[string]string, len(sec.ChannelKeys))
			for id, key := range sec.ChannelKeys {
				pk, err := protectSecretForAccount(key, fixedKeychainAccountExt("ch_"+id), false, hooks)
				if err != nil {
					return err
				}
				protChanKeys[id] = pk
			}
		}
		payload = persistedSecrets{
			Schema:      secretsSchemaVersionStandalone,
			Token:       protTok,
			ChannelKeys: protChanKeys,
		}
	}

	b, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	if err := writeProtectedFileAtomic(a.secretsPath, b, true); err != nil {
		return err
	}
	a.mu.Lock()
	a.lastSecretsHash = plainSum
	a.hasSecretsHash = true
	a.mu.Unlock()
	return nil
}

func (a *App) secretValuesLocked() []string {
	var out []string
	if a.config.Token != "" {
		out = append(out, a.config.Token)
	}
	for _, ch := range a.config.Channels {
		if ch.APIKey != "" {
			out = append(out, ch.APIKey)
		}
	}
	return out
}

var clientTokenRe = regexp.MustCompile(`mst_[0-9A-Za-z]{43}`)

func redactSecretValues(s string, secrets []string) string {
	for _, sec := range secrets {
		if sec != "" {
			s = strings.ReplaceAll(s, sec, "[redacted]")
		}
	}
	return clientTokenRe.ReplaceAllString(s, "[redacted]")
}

func (a *App) redactSecretsLocked(s string) string {
	return redactSecretValues(s, a.secretValuesLocked())
}
