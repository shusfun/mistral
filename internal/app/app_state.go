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
	reset  bool
	reason string
}

func loadPersistedFile(path string) (persistedState, error) {
	return loadPersistedFileForMode(path, false)
}

func loadPersistedFileForMode(path string, pluginMode bool) (persistedState, error) {
	out, _, _, err := loadPersistedFileDetailed(path, pluginMode)
	return out, err
}

func loadPersistedFileDetailed(path string, pluginMode bool) (persistedState, []byte, credentialRecovery, error) {
	var out persistedState
	var rec credentialRecovery
	b, err := os.ReadFile(path)
	if err != nil {
		return out, nil, rec, err
	}
	if len(bytes.TrimSpace(b)) == 0 {
		return out, nil, rec, errors.New("state_file_empty")
	}
	if err := json.Unmarshal(b, &out); err != nil {
		return out, nil, rec, err
	}
	noteReset := func(field string, cause error) {
		rec.reset = true
		if rec.reason == "" {
			rec.reason = cause.Error()
		}
		slog.Warn("credentials.unreadable_reset", "field", field, "reason", cause.Error(), "plugin_mode", pluginMode)
	}
	tok, _, err := unprotectSecretForMode(out.Config.Token, pluginMode)
	if err != nil {
		noteReset("token", err)
		tok = ""
	}
	cloudKey, _, err := unprotectSecretForMode(out.Config.CloudAPIKey, pluginMode)
	if err != nil {
		noteReset("cloud_api_key", err)
		cloudKey = ""
	}
	deeplKey, _, err := unprotectSecretForMode(out.Config.DeepLKey, pluginMode)
	if err != nil {
		noteReset("deepl_key", err)
		deeplKey = ""
	}
	keptTokens := make([]ExtensionGrant, 0, len(out.Config.ExtensionTokens))
	for i := range out.Config.ExtensionTokens {
		et, _, err := unprotectSecretForMode(out.Config.ExtensionTokens[i].Token, pluginMode)
		if err != nil {
			noteReset("extension_token", err)
			continue
		}
		out.Config.ExtensionTokens[i].Token = et
		keptTokens = append(keptTokens, out.Config.ExtensionTokens[i])
	}
	out.Config.ExtensionTokens = keptTokens
	out.Config.Token = tok
	out.Config.CloudAPIKey = cloudKey
	out.Config.DeepLKey = deeplKey
	return out, b, rec, nil
}

func (a *App) loadInitialState(dir string, pluginMode bool) (credRec credentialRecovery, loadedHash [32]byte, hasLoadedHash, pathsChanged bool, err error) {
	d, _, rec, loadErr := loadPersistedFileDetailed(a.statePath, pluginMode)
	if loadErr == nil {
		credRec = rec
		if sum, sumErr := a.stateDigest(d.Config, d.Installed, d.Operations); sumErr == nil {
			loadedHash = sum
			hasLoadedHash = true
		}
		if resolvePersistedPaths(&d, dir) {
			pathsChanged = true
			slog.Info("state.paths_remapped", "data_dir", dir)
		}
		a.config = d.Config
		a.installed = d.Installed
		a.operations = d.Operations
		return credRec, loadedHash, hasLoadedHash, pathsChanged, nil
	}
	if os.IsNotExist(loadErr) {
		a.freshState = true
		return credRec, loadedHash, false, false, nil
	}
	// Primary state.json is corrupt or truncated — automatically recover from state.json.bak (M-S01).
	bak, _, bakRec, bakErr := loadPersistedFileDetailed(a.statePath+".bak", pluginMode)
	if bakErr != nil {
		return credRec, loadedHash, false, false, fmt.Errorf("state_corrupt: %w", loadErr)
	}
	credRec = bakRec
	if resolvePersistedPaths(&bak, dir) {
		pathsChanged = true
		slog.Info("state.paths_remapped", "data_dir", dir)
	}
	slog.Warn("state.recovered_from_backup", "path", a.statePath, "cause", loadErr)
	a.config = bak.Config
	a.installed = bak.Installed
	a.operations = bak.Operations
	a.recoveredFromBackup = true
	return credRec, loadedHash, false, pathsChanged, nil
}

func (a *App) applyConfigDefaults() {
	if a.config.Token == "" {
		a.config.Token = randomToken()
	}
	if a.config.Theme == "" {
		a.config.Theme = "system"
	}
	if a.config.TranslateRouting == "" {
		a.config.TranslateRouting = "local-first"
	}
	if a.config.CloudServiceType == "" {
		a.config.CloudServiceType = "chat"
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

func (a *App) stateDigest(cfg Config, installed []Installed, ops []Operation) ([32]byte, error) {
	cfgCopy := cfg
	cfgCopy.ExtensionTokens = append([]ExtensionGrant(nil), cfg.ExtensionTokens...)
	installedCopy := append([]Installed(nil), installed...)
	opsCopy := append([]Operation(nil), ops...)
	payload := persistedState{
		Config:     cfgCopy,
		Installed:  installedCopy,
		Operations: opsCopy,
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
	a.mu.Lock()
	cfgCopy := a.config
	pluginMode := a.pluginMode
	cfgCopy.ExtensionTokens = append([]ExtensionGrant(nil), a.config.ExtensionTokens...)
	installedCopy := append([]Installed(nil), a.installed...)
	opsCopy := append([]Operation(nil), a.operations...)
	prevHash := a.lastSavedHash
	hasPrevHash := a.hasSavedHash
	a.mu.Unlock()

	plainSum, err := a.stateDigest(cfgCopy, installedCopy, opsCopy)
	if err != nil {
		return err
	}
	if hasPrevHash && prevHash == plainSum {
		if _, statErr := os.Stat(a.statePath); statErr == nil {
			return nil
		}
	}

	protTok, err := protectSecretForMode(cfgCopy.Token, pluginMode)
	if err != nil {
		return err
	}
	protCloud, err := protectSecretForMode(cfgCopy.CloudAPIKey, pluginMode)
	if err != nil {
		return err
	}
	protDeepL, err := protectSecretForMode(cfgCopy.DeepLKey, pluginMode)
	if err != nil {
		return err
	}
	for i := range cfgCopy.ExtensionTokens {
		pt, err := protectSecretForMode(cfgCopy.ExtensionTokens[i].Token, pluginMode)
		if err != nil {
			return err
		}
		cfgCopy.ExtensionTokens[i].Token = pt
	}
	cfgCopy.Token = protTok
	cfgCopy.CloudAPIKey = protCloud
	cfgCopy.DeepLKey = protDeepL

	payload := persistedState{
		Config:     cfgCopy,
		Installed:  installedCopy,
		Operations: opsCopy,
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
	// Preserve previous valid state.json as .bak before atomic replacement (M-S01).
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
	if err = safefs.Rename(tmp, a.statePath); err != nil {
		return err
	}
	a.mu.Lock()
	a.lastSavedHash = plainSum
	a.hasSavedHash = true
	a.mu.Unlock()
	return nil
}
