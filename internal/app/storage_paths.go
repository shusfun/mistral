package app

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	EnvMistralHotDir     = "MISTRAL_HOT_DIR"
	EnvMistralRuntimeDir = "MISTRAL_RUNTIME_DIR"
	EnvMistralModelsDir  = "MISTRAL_MODELS_DIR"

	EnvBerthStorageHot  = "BERTH_STORAGE_HOT"
	EnvBerthStorageWarm = "BERTH_STORAGE_WARM"
	EnvBerthStorageBulk = "BERTH_STORAGE_BULK"
)

// StorageDirs holds the resolved root directories for mistral's three storage tiers (ADR 0159).
// When no tier environment variables are set, all three roots fall back to the base dataDir.
type StorageDirs struct {
	Hot     string
	Runtime string
	Models  string
}

func cleanStoragePath(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	cleaned := filepath.Clean(trimmed)
	if !filepath.IsAbs(cleaned) {
		if abs, err := filepath.Abs(cleaned); err == nil {
			return filepath.Clean(abs)
		}
	}
	return cleaned
}

func resolveTierDir(getenv func(string) string, primaryEnv, fallbackEnv, baseDir string) string {
	if getenv != nil {
		if v := cleanStoragePath(getenv(primaryEnv)); v != "" {
			return v
		}
		if v := cleanStoragePath(getenv(fallbackEnv)); v != "" {
			return v
		}
	}
	return cleanStoragePath(baseDir)
}

// ResolveStorageDirsWithEnv resolves the three storage tier roots using getenv.
// Precedence per tier:
//   - Hot:     MISTRAL_HOT_DIR     > BERTH_STORAGE_HOT  > baseDir
//   - Runtime: MISTRAL_RUNTIME_DIR > BERTH_STORAGE_WARM > baseDir
//   - Models:  MISTRAL_MODELS_DIR  > BERTH_STORAGE_BULK > baseDir
func ResolveStorageDirsWithEnv(baseDir string, getenv func(string) string) StorageDirs {
	cleanBase := cleanStoragePath(baseDir)
	return StorageDirs{
		Hot:     resolveTierDir(getenv, EnvMistralHotDir, EnvBerthStorageHot, cleanBase),
		Runtime: resolveTierDir(getenv, EnvMistralRuntimeDir, EnvBerthStorageWarm, cleanBase),
		Models:  resolveTierDir(getenv, EnvMistralModelsDir, EnvBerthStorageBulk, cleanBase),
	}
}

// ResolveStorageDirs resolves the three storage tier roots using os.Getenv.
func ResolveStorageDirs(baseDir string) StorageDirs {
	return ResolveStorageDirsWithEnv(baseDir, os.Getenv)
}

// ResolveHotDir returns the resolved hot storage directory for baseDir using os.Getenv.
func ResolveHotDir(baseDir string) string {
	return ResolveStorageDirs(baseDir).Hot
}

// CtlResolveStorageDirs exposes three-tier storage path resolution for CLI and sidecar packages.
func CtlResolveStorageDirs(baseDir string) (StorageDirs, error) {
	resolved, err := resolveDataDir(baseDir)
	if err != nil {
		return StorageDirs{}, err
	}
	return ResolveStorageDirs(resolved), nil
}

func (a *App) storageDirs() StorageDirs {
	if a == nil {
		return StorageDirs{}
	}
	root := a.root()
	if root.storage.Hot != "" || root.storage.Runtime != "" || root.storage.Models != "" {
		return root.storage
	}
	return ResolveStorageDirs(root.dataDir)
}

// StorageDirs returns the resolved three-tier storage roots for this App.
func (a *App) StorageDirs() StorageDirs {
	return a.storageDirs()
}

func (d StorageDirs) unique(extra ...string) []string {
	candidates := append([]string{d.Hot, d.Runtime, d.Models}, extra...)
	seen := make(map[string]bool, len(candidates))
	out := make([]string, 0, len(candidates))
	for _, c := range candidates {
		cleaned := cleanStoragePath(c)
		if cleaned == "" {
			continue
		}
		key := cleaned
		if runtime.GOOS == "windows" {
			key = strings.ToLower(cleaned)
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, cleaned)
	}
	return out
}

func (a *App) sensitiveStorageDirs() []string {
	root := a.root()
	return root.storageDirs().unique(root.dataDir)
}
