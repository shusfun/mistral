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
	"strings"

	"github.com/shusfun/mistral/internal/safefs"
)

const (
	secretsFileName                = "secrets.json"
	secretsSchemaVersion           = 1
	secretsSchemaVersionStandalone = 1
	secretsSchemaVersionPlugin     = 2
)

type persistedSecrets struct {
	Schema          int              `json:"schema"`
	Token           string           `json:"token"`
	CloudAPIKey     string           `json:"cloud_api_key"`
	DeepLKey        string           `json:"deepl_key"`
	ExtensionTokens []ExtensionGrant `json:"extension_tokens"`
}

type secretFieldPresence struct {
	token           bool
	cloudAPIKey     bool
	deeplKey        bool
	extensionTokens bool
}

func (p secretFieldPresence) any() bool {
	return p.token || p.cloudAPIKey || p.deeplKey || p.extensionTokens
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
	_, p.cloudAPIKey = raw["cloud_api_key"]
	_, p.deeplKey = raw["deepl_key"]
	_, p.extensionTokens = raw["extension_tokens"]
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
	if presence.cloudAPIKey {
		out.CloudAPIKey, _ = unprotectOne("cloud_api_key", in.CloudAPIKey)
	}
	if presence.deeplKey {
		out.DeepLKey, _ = unprotectOne("deepl_key", in.DeepLKey)
	}
	if presence.extensionTokens {
		kept := make([]ExtensionGrant, 0, len(in.ExtensionTokens))
		for i := range in.ExtensionTokens {
			et, keep := unprotectOne("extension_token", in.ExtensionTokens[i].Token)
			if !keep {
				continue
			}
			g := in.ExtensionTokens[i]
			g.Token = et
			kept = append(kept, g)
		}
		out.ExtensionTokens = kept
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
		if presence.cloudAPIKey && !isProtectedSecretRef(parsed.CloudAPIKey) {
			plain.CloudAPIKey = parsed.CloudAPIKey
		}
		if presence.deeplKey && !isProtectedSecretRef(parsed.DeepLKey) {
			plain.DeepLKey = parsed.DeepLKey
		}
		if presence.extensionTokens {
			kept := make([]ExtensionGrant, 0, len(parsed.ExtensionTokens))
			for _, g := range parsed.ExtensionTokens {
				if !isProtectedSecretRef(g.Token) {
					kept = append(kept, g)
				}
			}
			plain.ExtensionTokens = kept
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
	if (!hasSec || !sec.presence.cloudAPIKey) && legacy.presence.cloudAPIKey {
		fallbackIn.CloudAPIKey = legacy.data.CloudAPIKey
		fallbackMask.cloudAPIKey = true
	}
	if (!hasSec || !sec.presence.deeplKey) && legacy.presence.deeplKey {
		fallbackIn.DeepLKey = legacy.data.DeepLKey
		fallbackMask.deeplKey = true
	}
	if (!hasSec || !sec.presence.extensionTokens) && legacy.presence.extensionTokens {
		fallbackIn.ExtensionTokens = legacy.data.ExtensionTokens
		fallbackMask.extensionTokens = true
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
			if fbMask.cloudAPIKey {
				pending.CloudAPIKey = fbPending.CloudAPIKey
				pendingMask.cloudAPIKey = true
			}
			if fbMask.deeplKey {
				pending.DeepLKey = fbPending.DeepLKey
				pendingMask.deeplKey = true
			}
			if fbMask.extensionTokens {
				pending.ExtensionTokens = append(pending.ExtensionTokens, fbPending.ExtensionTokens...)
				pendingMask.extensionTokens = true
			}
		}
		if fallbackMask.token && !isProtectedSecretRef(fallbackIn.Token) {
			merged.Token = fallbackIn.Token
		}
		if fallbackMask.cloudAPIKey && !isProtectedSecretRef(fallbackIn.CloudAPIKey) {
			merged.CloudAPIKey = fallbackIn.CloudAPIKey
		}
		if fallbackMask.deeplKey && !isProtectedSecretRef(fallbackIn.DeepLKey) {
			merged.DeepLKey = fallbackIn.DeepLKey
		}
		if fallbackMask.extensionTokens {
			for _, g := range fallbackIn.ExtensionTokens {
				if !isProtectedSecretRef(g.Token) {
					merged.ExtensionTokens = append(merged.ExtensionTokens, g)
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
	if fallbackMask.cloudAPIKey {
		merged.CloudAPIKey = fb.CloudAPIKey
	}
	if fallbackMask.deeplKey {
		merged.DeepLKey = fb.DeepLKey
	}
	if fallbackMask.extensionTokens {
		merged.ExtensionTokens = fb.ExtensionTokens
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
	grants := make([]ExtensionGrant, len(cfg.ExtensionTokens))
	copy(grants, cfg.ExtensionTokens)
	return persistedSecrets{
		Schema:          secretsSchemaVersion,
		Token:           cfg.Token,
		CloudAPIKey:     cfg.CloudAPIKey,
		DeepLKey:        cfg.DeepLKey,
		ExtensionTokens: grants,
	}
}

func secretsDigest(sec persistedSecrets) ([32]byte, error) {
	return secretsDigestForSchema(sec, secretsSchemaVersionStandalone)
}

func secretsDigestForSchema(sec persistedSecrets, schema int) ([32]byte, error) {
	if sec.ExtensionTokens == nil {
		sec.ExtensionTokens = []ExtensionGrant{}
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
		grants := sec.ExtensionTokens
		if grants == nil {
			grants = []ExtensionGrant{}
		}
		payload = persistedSecrets{
			Schema:          secretsSchemaVersionPlugin,
			Token:           sec.Token,
			CloudAPIKey:     sec.CloudAPIKey,
			DeepLKey:        sec.DeepLKey,
			ExtensionTokens: grants,
		}
	} else {
		hooks := getCredentialHooks()
		protTok, err := protectSecretForAccount(sec.Token, fixedKeychainAccountToken, false, hooks)
		if err != nil {
			return err
		}
		protCloud, err := protectSecretForAccount(sec.CloudAPIKey, fixedKeychainAccountCloudAPIKey, false, hooks)
		if err != nil {
			return err
		}
		protDeepL, err := protectSecretForAccount(sec.DeepLKey, fixedKeychainAccountDeepLKey, false, hooks)
		if err != nil {
			return err
		}
		protGrants := make([]ExtensionGrant, len(sec.ExtensionTokens))
		for i := range sec.ExtensionTokens {
			pt, err := protectSecretForAccount(sec.ExtensionTokens[i].Token, fixedKeychainAccountExt(sec.ExtensionTokens[i].ID), false, hooks)
			if err != nil {
				return err
			}
			protGrants[i] = sec.ExtensionTokens[i]
			protGrants[i].Token = pt
		}
		payload = persistedSecrets{
			Schema:          secretsSchemaVersionStandalone,
			Token:           protTok,
			CloudAPIKey:     protCloud,
			DeepLKey:        protDeepL,
			ExtensionTokens: protGrants,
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
	if a.config.CloudAPIKey != "" {
		out = append(out, a.config.CloudAPIKey)
	}
	if a.config.DeepLKey != "" {
		out = append(out, a.config.DeepLKey)
	}
	for _, g := range a.config.ExtensionTokens {
		if g.Token != "" {
			out = append(out, g.Token)
		}
	}
	return out
}

func redactSecretValues(s string, secrets []string) string {
	for _, sec := range secrets {
		if sec != "" {
			s = strings.ReplaceAll(s, sec, "[redacted]")
		}
	}
	return s
}

func (a *App) redactSecretsLocked(s string) string {
	return redactSecretValues(s, a.secretValuesLocked())
}
