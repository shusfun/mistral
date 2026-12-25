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
	secretsFileName      = "secrets.json"
	secretsSchemaVersion = 1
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
	data     persistedSecrets
	presence secretFieldPresence
	recovery credentialRecovery
	migrated bool
}

type rawLegacySecrets struct {
	data     persistedSecrets
	presence secretFieldPresence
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

func extractRawLegacySecrets(b []byte) rawLegacySecrets {
	var out rawLegacySecrets
	if len(bytes.TrimSpace(b)) == 0 {
		return out
	}
	var root struct {
		Config map[string]json.RawMessage `json:"config"`
	}
	if err := json.Unmarshal(b, &root); err != nil || root.Config == nil {
		return out
	}
	out.presence = parseSecretPresence(root.Config)
	if !out.presence.any() {
		return out
	}
	if rawCfg, err := json.Marshal(root.Config); err == nil {
		var legacyCfg struct {
			Token           string           `json:"token"`
			CloudAPIKey     string           `json:"cloud_api_key"`
			DeepLKey        string           `json:"deepl_key"`
			ExtensionTokens []ExtensionGrant `json:"extension_tokens"`
		}
		if json.Unmarshal(rawCfg, &legacyCfg) == nil {
			out.data = persistedSecrets{
				Schema:          secretsSchemaVersion,
				Token:           legacyCfg.Token,
				CloudAPIKey:     legacyCfg.CloudAPIKey,
				DeepLKey:        legacyCfg.DeepLKey,
				ExtensionTokens: legacyCfg.ExtensionTokens,
			}
		}
	}
	return out
}

func fileConfigHasLegacySecrets(path string) bool {
	b, err := os.ReadFile(path)
	if err != nil || len(bytes.TrimSpace(b)) == 0 {
		return false
	}
	var root struct {
		Config map[string]json.RawMessage `json:"config"`
	}
	if err := json.Unmarshal(b, &root); err != nil {
		return false
	}
	return parseSecretPresence(root.Config).any()
}

func unprotectSecretFields(in persistedSecrets, presence secretFieldPresence, pluginMode bool) (persistedSecrets, credentialRecovery, bool) {
	out := persistedSecrets{Schema: secretsSchemaVersion}
	var rec credentialRecovery
	migrated := false
	noteReset := func(field string, cause error) {
		rec.reset = true
		if rec.reason == "" {
			rec.reason = cause.Error()
		}
		slog.Warn("credentials.unreadable_reset", "field", field, "reason", cause.Error(), "plugin_mode", pluginMode)
	}
	if presence.token {
		tok, mig, err := unprotectSecretForMode(in.Token, pluginMode)
		if err != nil {
			noteReset("token", err)
			tok = ""
		} else if mig {
			migrated = true
		}
		out.Token = tok
	}
	if presence.cloudAPIKey {
		ck, mig, err := unprotectSecretForMode(in.CloudAPIKey, pluginMode)
		if err != nil {
			noteReset("cloud_api_key", err)
			ck = ""
		} else if mig {
			migrated = true
		}
		out.CloudAPIKey = ck
	}
	if presence.deeplKey {
		dk, mig, err := unprotectSecretForMode(in.DeepLKey, pluginMode)
		if err != nil {
			noteReset("deepl_key", err)
			dk = ""
		} else if mig {
			migrated = true
		}
		out.DeepLKey = dk
	}
	if presence.extensionTokens {
		kept := make([]ExtensionGrant, 0, len(in.ExtensionTokens))
		for i := range in.ExtensionTokens {
			et, mig, err := unprotectSecretForMode(in.ExtensionTokens[i].Token, pluginMode)
			if err != nil {
				noteReset("extension_token", err)
				continue
			}
			if mig {
				migrated = true
			}
			g := in.ExtensionTokens[i]
			g.Token = et
			kept = append(kept, g)
		}
		out.ExtensionTokens = kept
	}
	return out, rec, migrated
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
	if parsed.Schema != secretsSchemaVersion {
		return out, fmt.Errorf("secrets_schema_unsupported: %d", parsed.Schema)
	}
	presence := parseSecretPresence(raw)
	unprot, rec, migrated := unprotectSecretFields(parsed, presence, pluginMode)
	out.data = unprot
	out.presence = presence
	out.recovery = rec
	out.migrated = migrated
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

func mergeSecretsWithLegacy(sec loadedSecrets, hasSec bool, legacy rawLegacySecrets, pluginMode bool) (merged persistedSecrets, rec credentialRecovery, migrated, filledFromLegacy bool) {
	merged = persistedSecrets{Schema: secretsSchemaVersion}
	if hasSec {
		merged = sec.data
		rec = sec.recovery
		migrated = sec.migrated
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
		return merged, rec, migrated, false
	}

	filledFromLegacy = true
	fb, fbRec, fbMig := unprotectSecretFields(fallbackIn, fallbackMask, pluginMode)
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
	if fbRec.reset {
		rec.reset = true
		if rec.reason == "" {
			rec.reason = fbRec.reason
		}
	}
	if fbMig {
		migrated = true
	}
	return merged, rec, migrated, filledFromLegacy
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
	if sec.ExtensionTokens == nil {
		sec.ExtensionTokens = []ExtensionGrant{}
	}
	sec.Schema = secretsSchemaVersion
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
	sec := secretsFromConfig(a.config)
	pluginMode := a.pluginMode
	prevHash := a.lastSecretsHash
	hasPrevHash := a.hasSecretsHash
	a.mu.Unlock()

	plainSum, err := secretsDigest(sec)
	if err != nil {
		return err
	}
	if hasPrevHash && prevHash == plainSum {
		if _, statErr := os.Stat(a.secretsPath); statErr == nil {
			return nil
		}
	}

	protTok, err := protectSecretForMode(sec.Token, pluginMode)
	if err != nil {
		return err
	}
	protCloud, err := protectSecretForMode(sec.CloudAPIKey, pluginMode)
	if err != nil {
		return err
	}
	protDeepL, err := protectSecretForMode(sec.DeepLKey, pluginMode)
	if err != nil {
		return err
	}
	protGrants := make([]ExtensionGrant, len(sec.ExtensionTokens))
	for i := range sec.ExtensionTokens {
		pt, err := protectSecretForMode(sec.ExtensionTokens[i].Token, pluginMode)
		if err != nil {
			return err
		}
		protGrants[i] = sec.ExtensionTokens[i]
		protGrants[i].Token = pt
	}
	payload := persistedSecrets{
		Schema:          secretsSchemaVersion,
		Token:           protTok,
		CloudAPIKey:     protCloud,
		DeepLKey:        protDeepL,
		ExtensionTokens: protGrants,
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
