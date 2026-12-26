package app

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"

	"github.com/shusfun/mistral/internal/safefs"
	"github.com/shusfun/mistral/internal/store"
)

type credentialRecovery struct {
	reset         bool
	reason        string
	transient     bool
	pendingReason string
}

type initialLoadResult struct {
	credRec                    credentialRecovery
	stateHash                  [32]byte
	hasStateHash               bool
	secretsHash                [32]byte
	hasSecretsHash             bool
	hasSecretsFile             bool
	secretsRecoveredFromBackup bool
	secretsFilledFromLegacy    bool
	secretsMigrated            bool
	secretsHadClientTokens     bool
	hasPendingClientRefs       bool
	secretsReadOnly            bool
	secretsArchived            bool
	hasPendingSecrets          bool
	pendingSecrets             persistedSecrets
	pendingSecretsMask         secretFieldPresence
	oldKeychainRefs            []legacyKeychainRef
	legacyClientGrants         []legacyClientGrant
	legacyStateHadSecrets      bool
	legacyBakHadSecrets        bool
	pathsChanged               bool
	stateMigrated              bool
	scopeMappings              []store.LegacyScopeMapping
}

func loadPersistedFile(path string) (persistedState, error) {
	return loadPersistedFileForMode(path, false)
}

func loadPersistedFileForMode(path string, _ bool) (persistedState, error) {
	out, _, err := loadPersistedStateRaw(path)
	return out, err
}

func loadPersistedStateRaw(path string) (persistedState, []byte, error) {
	var out persistedState
	b, err := os.ReadFile(path)
	if err != nil {
		return out, nil, err
	}
	if len(bytes.TrimSpace(b)) == 0 {
		return out, nil, errors.New("state_file_empty")
	}
	if err := json.Unmarshal(b, &out); err != nil {
		return out, nil, err
	}
	return out, b, nil
}

func (a *App) loadInitialState(dir string, pluginMode bool) (initialLoadResult, error) {
	var res initialLoadResult
	var legacy rawLegacySecrets

	// 1. Read state.json (fallback to state.json.bak if corrupt/empty), checking legacy secret key presence.
	d, rawState, loadErr := loadPersistedStateRaw(a.statePath)
	switch {
	case loadErr == nil:
		legacy = extractRawLegacySecrets(rawState)
		res.legacyStateHadSecrets = legacy.presence.any()
		var rawEnv struct {
			Config json.RawMessage `json:"config"`
		}
		_ = json.Unmarshal(rawState, &rawEnv)
		if sm, migClients, mig, migErr := migratePersistedConfigForMode(rawEnv.Config, &d.Config, pluginMode); migErr == nil {
			res.scopeMappings = sm
			res.stateMigrated = mig
			if mig {
				for _, ch := range d.Config.Channels {
					if ch.ID != "" && ch.APIKey != "" {
						if legacy.data.ChannelKeys == nil {
							legacy.data.ChannelKeys = map[string]string{}
						}
						if _, exists := legacy.data.ChannelKeys[ch.ID]; !exists {
							legacy.data.ChannelKeys[ch.ID] = ch.APIKey
							legacy.presence.channelKeys = true
							res.legacyStateHadSecrets = true
						}
					}
				}
				if len(migClients) > 0 && !legacy.presence.clientTokens {
					legacy.data.ClientTokens = migClients
					legacy.presence.clientTokens = true
					res.legacyStateHadSecrets = true
				}
			}
		}
		if sum, sumErr := a.stateDigest(d.Config, d.Installed, d.Operations, d.LastCheckedAt, d.LastCheckedVersion); sumErr == nil {
			res.stateHash = sum
			res.hasStateHash = true
		}
		if resolvePersistedPaths(&d, dir) {
			res.pathsChanged = true
			slog.Info("state.paths_remapped", "data_dir", dir)
		}
		a.config = d.Config
		a.installed = d.Installed
		a.operations = d.Operations
		a.lastCheckedAt = d.LastCheckedAt
		a.lastCheckedVersion = d.LastCheckedVersion
	case os.IsNotExist(loadErr):
		a.freshState = true
	default:
		// Primary state.json is corrupt or truncated — automatically recover from state.json.bak (M-S01).
		bak, rawBak, bakErr := loadPersistedStateRaw(a.statePath + ".bak")
		if bakErr != nil {
			return res, fmt.Errorf("state_corrupt: %w", loadErr)
		}
		legacy = extractRawLegacySecrets(rawBak)
		var rawEnv struct {
			Config json.RawMessage `json:"config"`
		}
		_ = json.Unmarshal(rawBak, &rawEnv)
		if sm, migClients, mig, migErr := migratePersistedConfigForMode(rawEnv.Config, &bak.Config, pluginMode); migErr == nil {
			res.scopeMappings = sm
			res.stateMigrated = mig
			if len(migClients) > 0 && !legacy.presence.clientTokens {
				legacy.data.ClientTokens = migClients
				legacy.presence.clientTokens = true
			}
		}
		if resolvePersistedPaths(&bak, dir) {
			res.pathsChanged = true
			slog.Info("state.paths_remapped", "data_dir", dir)
		}
		slog.Warn("state.recovered_from_backup", "path", a.statePath, "cause", loadErr)
		a.config = bak.Config
		a.installed = bak.Installed
		a.operations = bak.Operations
		a.lastCheckedAt = bak.LastCheckedAt
		a.lastCheckedVersion = bak.LastCheckedVersion
		a.recoveredFromBackup = true
	}

	// Separately inspect state.json.bak for any residual legacy secret keys.
	res.legacyBakHadSecrets = fileConfigHasLegacySecrets(a.statePath + ".bak")

	// 2. Read secrets.json (fallback to secrets.json.bak if corrupt/empty/unsupported schema).
	var sec loadedSecrets
	secLoaded, secErr := loadSecretsFileDetailed(a.secretsPath, pluginMode)
	if secErr == nil {
		sec = secLoaded
		res.hasSecretsFile = true
		res.secretsHadClientTokens = sec.presence.clientTokens
		targetSchema := secretsSchemaForMode(pluginMode)
		if sec.schema == targetSchema && !sec.presence.clientTokens && !sec.hasPendingLegacy && !sec.recovery.transient && !sec.recovery.reset {
			if sum, sumErr := secretsDigestForSchema(sec.data, targetSchema); sumErr == nil {
				res.secretsHash = sum
				res.hasSecretsHash = true
			}
		}
	} else if !os.IsNotExist(secErr) {
		bakSec, bakSecErr := loadSecretsFileDetailed(a.secretsPath+".bak", pluginMode)
		if bakSecErr == nil {
			slog.Warn("secrets.recovered_from_backup", "path", a.secretsPath, "cause", secErr)
			sec = bakSec
			res.hasSecretsFile = true
			res.secretsHadClientTokens = sec.presence.clientTokens
			res.secretsRecoveredFromBackup = true
		} else {
			if archived, archErr := archiveUnreadableSecrets(a.secretsPath); archErr == nil && archived != "" {
				res.secretsArchived = true
				slog.Warn("secrets.archived_unreadable", "path", a.secretsPath, "archive", archived, "cause", secErr)
			}
			slog.Warn("secrets.unreadable_reset", "path", a.secretsPath, "cause", secErr)
			res.credRec.reset = true
			res.credRec.reason = secErr.Error()
		}
	}

	// 3. Merge secrets with strict precedence: secrets.json wins over stale legacy state.json.
	merged, rec, migrated, filledFromLegacy, pending, pendingMask, hasPending, oldRefs := mergeSecretsWithLegacy(sec, res.hasSecretsFile, legacy, pluginMode)
	if rec.transient {
		res.credRec.transient = true
		res.credRec.pendingReason = rec.pendingReason
		res.secretsReadOnly = true
	}
	if rec.reset && !res.secretsReadOnly {
		res.credRec.reset = true
		if res.credRec.reason == "" {
			res.credRec.reason = rec.reason
		}
	}
	if hasPending && pluginMode {
		res.hasPendingSecrets = true
		res.pendingSecrets = pending
		res.pendingSecretsMask = pendingMask
		res.secretsReadOnly = true
		res.credRec.pendingReason = credentialsPendingMigrating
	}
	res.oldKeychainRefs = oldRefs
	res.secretsMigrated = migrated
	res.secretsFilledFromLegacy = filledFromLegacy

	if res.hasSecretsFile || filledFromLegacy {
		if merged.Token != "" {
			a.config.Token = merged.Token
		} else if !res.secretsReadOnly {
			a.config.Token = ""
		}
		for i := range a.config.Channels {
			a.config.Channels[i].APIKey = ""
			if k, ok := merged.ChannelKeys[a.config.Channels[i].ID]; ok {
				a.config.Channels[i].APIKey = k
			}
		}
		for _, g := range merged.ClientTokens {
			if g.Token != "" && !isProtectedSecretRef(g.Token) {
				res.legacyClientGrants = append(res.legacyClientGrants, g)
			} else if isProtectedSecretRef(g.Token) {
				res.hasPendingClientRefs = true
			}
		}
		if pendingMask.clientTokens {
			res.hasPendingClientRefs = true
		}
	}
	return res, nil
}

func (a *App) applyConfigDefaults() {
	if a.config.Token == "" {
		a.config.Token = randomToken()
	}
	if a.config.Theme == "" {
		a.config.Theme = "system"
	}
	if len(a.config.RouteOrder) == 0 && len(a.config.Channels) == 0 {
		a.config.RouteOrder = []string{"local"}
	}
	if a.config.DefaultTargetLang == "" {
		a.config.DefaultTargetLang = "zh-CN"
	}
	if a.config.CacheBudgetBytes <= 0 {
		a.config.CacheBudgetBytes = store.DefaultModelBudgetBytes
	}
	// Populate empty legacy ModelVersion when a single installed revision matches (M-VA).
	if a.config.ModelVersion == "" {
		if m, ok := a.modelLocked(a.config.Model, ""); ok {
			a.config.ModelVersion = m.Version
		}
	}
}

func writeSyncedFile(path string, data []byte, perm os.FileMode) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, perm)
	if err != nil {
		return err
	}
	if _, err = f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err = f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

func stripConfigSecrets(cfg Config) Config {
	if len(cfg.Channels) > 0 {
		chCopy := make([]Channel, len(cfg.Channels))
		for i, ch := range cfg.Channels {
			ch.APIKey = ""
			chCopy[i] = ch
		}
		cfg.Channels = chCopy
	}
	cfg.Token = ""
	return cfg
}

func (a *App) stateDigest(cfg Config, installed []Installed, ops []Operation, lastCheckedAt, lastCheckedVersion string) ([32]byte, error) {
	installedCopy := append([]Installed(nil), installed...)
	opsCopy := append([]Operation(nil), ops...)
	payload := persistedState{
		Config:             stripConfigSecrets(cfg),
		Installed:          installedCopy,
		Operations:         opsCopy,
		LastCheckedAt:      lastCheckedAt,
		LastCheckedVersion: lastCheckedVersion,
	}
	relativizePersistedPaths(&payload, a.dataDir)
	b, err := json.Marshal(payload)
	if err != nil {
		return [32]byte{}, err
	}
	return sha256.Sum256(b), nil
}

func (a *App) save() error {
	if a.parent != nil {
		return nil
	}
	a.persist.Lock()
	defer a.persist.Unlock()
	if err := a.saveSecretsLocked(); err != nil {
		return err
	}
	return a.saveStateLocked(true)
}

func (a *App) saveStateLocked(backupPrev bool) error {
	a.mu.Lock()
	cfgCopy := cloneConfig(a.config)
	installedCopy := append([]Installed(nil), a.installed...)
	opsCopy := append([]Operation(nil), a.operations...)
	a.mu.Unlock()
	return a.saveStateForLocked(cfgCopy, installedCopy, opsCopy, backupPrev)
}

func (a *App) writePersistedStateLocked(cfgCopy Config, installedCopy []Installed, opsCopy []Operation) error {
	if err := a.saveSecretsForLocked(secretsFromConfig(cfgCopy)); err != nil {
		return err
	}
	return a.saveStateForLocked(cfgCopy, installedCopy, opsCopy, true)
}

func (a *App) saveStateForLocked(cfgCopy Config, installedCopy []Installed, opsCopy []Operation, backupPrev bool) error {
	a.mu.Lock()
	prevHash := a.lastStateHash
	hasPrevHash := a.hasStateHash
	checkedAt := a.lastCheckedAt
	checkedVer := a.lastCheckedVersion
	a.mu.Unlock()

	plainSum, err := a.stateDigest(cfgCopy, installedCopy, opsCopy, checkedAt, checkedVer)
	if err != nil {
		return err
	}
	if hasPrevHash && prevHash == plainSum {
		if _, statErr := os.Stat(a.statePath); statErr == nil {
			return nil
		}
	}

	payload := persistedState{
		Config:             stripConfigSecrets(cfgCopy),
		Installed:          installedCopy,
		Operations:         opsCopy,
		LastCheckedAt:      checkedAt,
		LastCheckedVersion: checkedVer,
	}
	relativizePersistedPaths(&payload, a.dataDir)
	b, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}

	tmp := fmt.Sprintf("%s.%s.tmp", a.statePath, randomToken()[:12])
	defer func() { _ = safefs.Remove(tmp) }()
	if err = writeSyncedFile(tmp, b, 0600); err != nil {
		return err
	}
	// Preserve previous valid (non-legacy) state.json as .bak before atomic replacement (M-S01).
	if backupPrev {
		if prev, readErr := os.ReadFile(a.statePath); readErr == nil && len(bytes.TrimSpace(prev)) > 0 {
			var check map[string]any
			if json.Unmarshal(prev, &check) == nil {
				bakTmp := fmt.Sprintf("%s.%s.bak.tmp", a.statePath, randomToken()[:12])
				if writeSyncedFile(bakTmp, prev, 0600) == nil {
					_ = safefs.Rename(bakTmp, a.statePath+".bak")
				}
				_ = safefs.Remove(bakTmp)
			}
		}
	}
	if err = safefs.Rename(tmp, a.statePath); err != nil {
		return err
	}
	a.mu.Lock()
	a.lastStateHash = plainSum
	a.hasStateHash = true
	a.mu.Unlock()
	return nil
}

func (a *App) overwriteStateBackupWithSanitized() error {
	b, err := os.ReadFile(a.statePath)
	if err != nil {
		return err
	}
	bakTmp := fmt.Sprintf("%s.%s.bak.tmp", a.statePath, randomToken()[:12])
	defer func() { _ = safefs.Remove(bakTmp) }()
	if err := writeSyncedFile(bakTmp, b, 0600); err != nil {
		return err
	}
	return safefs.Rename(bakTmp, a.statePath+".bak")
}
