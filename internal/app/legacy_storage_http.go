package app

import (
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/shusfun/mistral/internal/safefs"
)

func isStandardDataDir(currentDataDir string) bool {
	if strings.TrimSpace(currentDataDir) == "" {
		return false
	}
	base, err := os.UserConfigDir()
	if err != nil || base == "" {
		return false
	}
	stdDir := filepath.Join(base, "mistral")
	absStd, err := filepath.Abs(stdDir)
	if err != nil {
		return false
	}
	absCur, err := filepath.Abs(currentDataDir)
	if err != nil {
		return false
	}
	absStd = filepath.Clean(absStd)
	absCur = filepath.Clean(absCur)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(absStd, absCur)
	}
	return absStd == absCur
}

func legacyManagerDirPath(currentDataDir string) (string, bool) {
	if !isStandardDataDir(currentDataDir) {
		return "", false
	}
	base, err := os.UserConfigDir()
	if err != nil || base == "" {
		return "", false
	}
	legacy := filepath.Join(base, "mistral-gui")
	absLegacy, err := filepath.Abs(legacy)
	if err != nil {
		return "", false
	}
	absCurrent, _ := filepath.Abs(currentDataDir)
	if strings.EqualFold(filepath.Clean(absLegacy), filepath.Clean(absCurrent)) {
		return "", false
	}
	info, err := os.Lstat(absLegacy)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return absLegacy, false
	}
	return absLegacy, true
}

func measureDirBytesBounded(dir string) int64 {
	var total int64
	count := 0
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		count++
		if count > 20000 {
			return fs.SkipAll
		}
		if d.Type().IsRegular() {
			if info, iErr := d.Info(); iErr == nil {
				total += info.Size()
			}
		}
		return nil
	})
	return total
}

func (a *App) legacyStorageStatusHandler(w http.ResponseWriter, _ *http.Request) {
	if a.root().isPluginMode() {
		fail(w, http.StatusConflict, "plugin_managed_storage")
		return
	}
	legacyPath, exists := legacyManagerDirPath(a.root().dataDir)
	var bytes int64
	if exists {
		bytes = measureDirBytesBounded(legacyPath)
	}
	writeJSON(w, 200, map[string]any{
		"exists": exists,
		"path":   legacyPath,
		"bytes":  bytes,
	})
}

func (a *App) legacyStorageCleanupHandler(w http.ResponseWriter, r *http.Request) {
	if a.root().isPluginMode() {
		fail(w, http.StatusConflict, "plugin_managed_storage")
		return
	}
	if !isStandardDataDir(a.root().dataDir) {
		fail(w, 403, "legacy_cleanup_forbidden")
		return
	}
	var body struct {
		Confirm bool `json:"confirm"`
	}
	if status, code := decodeStrict(w, r, 4096, &body); status != 0 {
		fail(w, status, code)
		return
	}
	if !body.Confirm {
		fail(w, 400, "confirmation_required")
		return
	}
	legacyPath, exists := legacyManagerDirPath(a.root().dataDir)
	if !exists || filepath.Base(legacyPath) != "mistral-gui" {
		writeJSON(w, 200, map[string]any{"removed": false, "bytes_freed": 0})
		return
	}
	freed := measureDirBytesBounded(legacyPath)
	if err := safefs.RemoveAll(legacyPath); err != nil {
		fail(w, 500, "cleanup_failed")
		return
	}
	writeJSON(w, 200, map[string]any{"removed": true, "bytes_freed": freed})
}
