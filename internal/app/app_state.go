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

type initialLoadResult struct {
	stateHash                  [32]byte
	hasStateHash               bool
	secretsHash                [32]byte
	hasSecretsHash             bool
	hasSecretsFile             bool
	secretsRecoveredFromBackup bool
	secretsArchived            bool
	secretsReset               bool
	secretsResetReason         string
	pathsChanged               bool
}

func loadPersistedFile(path string) (persistedState, error) {
	var out persistedState
	b, err := os.ReadFile(path)
	if err != nil {
		return out, err
	}
	if len(bytes.TrimSpace(b)) == 0 {
		return out, errors.New("state_file_empty")
	}
	if err := json.Unmarshal(b, &out); err != nil {
		return out, err
	}
	return out, nil
}

func (a *App) loadInitialState(dirs StorageDirs) (initialLoadResult, error) {
	var res initialLoadResult

	// 1. Read state.json (fallback to state.json.bak if corrupt/empty).
	d, loadErr := loadPersistedFile(a.statePath)
	switch {
	case loadErr == nil:
		if sum, sumErr := a.stateDigest(d.Config, d.Installed, d.Operations); sumErr == nil {
			res.stateHash = sum
			res.hasStateHash = true
		}
		if resolvePersistedPathsDirs(&d, dirs) {
			res.pathsChanged = true
			slog.Info("state.paths_remapped", "data_dir", dirs.Hot)
		}
		a.config = d.Config
		a.installed = d.Installed
		a.operations = d.Operations
	case os.IsNotExist(loadErr):
		a.freshState = true
	default:
		bak, bakErr := loadPersistedFile(a.statePath + ".bak")
		if bakErr != nil {
			return res, fmt.Errorf("state_corrupt: %w", loadErr)
		}
		if resolvePersistedPathsDirs(&bak, dirs) {
			res.pathsChanged = true
			slog.Info("state.paths_remapped", "data_dir", dirs.Hot)
		}
		slog.Warn("state.recovered_from_backup", "path", a.statePath, "cause", loadErr)
		a.config = bak.Config
		a.installed = bak.Installed
		a.operations = bak.Operations
		a.recoveredFromBackup = true
	}

	// 2. Read secrets.json (fallback to secrets.json.bak if corrupt/empty/unsupported schema).
	var sec persistedSecrets
	secLoaded, secErr := loadSecretsFile(a.secretsPath)
	if secErr == nil {
		sec = secLoaded
		res.hasSecretsFile = true
		if sum, sumErr := secretsDigest(sec); sumErr == nil {
			res.secretsHash = sum
			res.hasSecretsHash = true
		}
	} else if !os.IsNotExist(secErr) {
		bakSec, bakSecErr := loadSecretsFile(a.secretsPath + ".bak")
		if bakSecErr == nil {
			slog.Warn("secrets.recovered_from_backup", "path", a.secretsPath, "cause", secErr)
			sec = bakSec
			res.hasSecretsFile = true
			res.secretsRecoveredFromBackup = true
		} else {
			if archived, archErr := archiveUnreadableSecrets(a.secretsPath); archErr == nil && archived != "" {
				res.secretsArchived = true
				slog.Warn("secrets.archived_unreadable", "path", a.secretsPath, "archive", archived, "cause", secErr)
			}
			slog.Warn("secrets.unreadable_reset", "path", a.secretsPath, "cause", secErr)
			res.secretsReset = true
			res.secretsResetReason = secErr.Error()
		}
	}

	if res.hasSecretsFile {
		a.config.Token = sec.Token
		for i := range a.config.Channels {
			a.config.Channels[i].APIKey = ""
			if k, ok := sec.ChannelKeys[a.config.Channels[i].ID]; ok {
				a.config.Channels[i].APIKey = k
			}
		}
	} else if res.secretsReset {
		a.config.Token = ""
		for i := range a.config.Channels {
			a.config.Channels[i].APIKey = ""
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

func (a *App) stateDigest(cfg Config, installed []Installed, ops []Operation) ([32]byte, error) {
	installedCopy := append([]Installed(nil), installed...)
	opsCopy := append([]Operation(nil), ops...)
	payload := persistedState{
		Config:     stripConfigSecrets(cfg),
		Installed:  installedCopy,
		Operations: opsCopy,
	}
	relativizePersistedPathsDirs(&payload, a.storageDirs())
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
	if a.persistClosed {
		return nil
	}
	return a.saveLocked()
}

func (a *App) saveLocked() error {
	if err := a.saveSecretsLocked(); err != nil {
		return err
	}
	return a.saveStateLocked(true)
}

func (a *App) closePersist() error {
	if a.parent != nil {
		return nil
	}
	a.persist.Lock()
	defer a.persist.Unlock()
	if a.persistClosed {
		return nil
	}
	err := a.saveLocked()
	a.persistClosed = true
	return err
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

	payload := persistedState{
		Config:     stripConfigSecrets(cfgCopy),
		Installed:  installedCopy,
		Operations: opsCopy,
	}
	relativizePersistedPathsDirs(&payload, a.storageDirs())
	b, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}

	tmp := fmt.Sprintf("%s.%s.tmp", a.statePath, randomToken()[:12])
	defer func() { _ = safefs.Remove(tmp) }()
	if err = writeSyncedFile(tmp, b, 0600); err != nil {
		return err
	}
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
