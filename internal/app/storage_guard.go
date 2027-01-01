package app

import (
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/shusfun/mistral/internal/safefs"
)

// DataDirLock guards single-instance ownership of a data directory across ports (M-S10).
type DataDirLock struct {
	release func()
	once    sync.Once
}

func (l *DataDirLock) Release() {
	if l == nil {
		return
	}
	l.once.Do(func() {
		if l.release != nil {
			l.release()
		}
	})
}

func defaultPluginDataDir() (string, error) {
	if runtime.GOOS == "windows" {
		if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
			return filepath.Join(localAppData, "Berth", "plugin-work", "mistral", "data"), nil
		}
	}
	base, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "Berth", "plugin-work", "mistral", "data"), nil
}

func resolveDataDir(dir string) (string, error) {
	if strings.TrimSpace(dir) == "" {
		var err error
		dir, err = defaultPluginDataDir()
		if err != nil {
			return "", err
		}
	}
	return filepath.Abs(dir)
}

func AcquireDataDirLock(dir string) (*DataDirLock, error) {
	resolved, err := resolveDataDir(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(resolved, 0700); err != nil {
		return nil, err
	}
	rel, err := lockFileExclusive(filepath.Join(resolved, "instance.lock"))
	if err != nil {
		return nil, err
	}
	return &DataDirLock{release: rel}, nil
}

const diskSafetyHeadroom = 256 << 20 // 256 MiB reserve

// checkDiskSpace verifies free space in dataDir before large downloads, archive extractions, or imports (M-S04).
func checkDiskSpace(dir string, requiredBytes int64) error {
	if requiredBytes <= 0 {
		return nil
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	avail, err := diskFreeBytes(dir)
	if err != nil || avail == 0 {
		return nil
	}
	needed := uint64(requiredBytes) + diskSafetyHeadroom
	if avail < needed {
		return fmt.Errorf("insufficient_disk_space: need %d bytes, available %d bytes", needed, avail)
	}
	return nil
}

type TempStorageSummary struct {
	PartialBytes int64 `json:"partial_bytes"`
	PartialCount int   `json:"partial_count"`
	StagingBytes int64 `json:"staging_bytes"`
	StagingCount int   `json:"staging_count"`
	TotalBytes   int64 `json:"total_bytes"`
}

func dirSize(path string) int64 {
	var sum int64
	_ = filepath.WalkDir(path, func(_ string, d fs.DirEntry, e error) error {
		if e != nil || d.IsDir() {
			return nil
		}
		if info, err := d.Info(); err == nil {
			sum += info.Size()
		}
		return nil
	})
	return sum
}

// cleanupStartupStaging removes abandoned .importing and .staging directories while keeping resumable .part files (M-S05).
func cleanupStartupStaging(dataDir string) {
	for _, sub := range []string{"models", "engines", "ocr"} {
		root := filepath.Join(dataDir, sub)
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, e error) error {
			if e != nil || p == root {
				return nil
			}
			name := d.Name()
			if d.IsDir() && (strings.HasSuffix(name, ".staging") || strings.HasSuffix(name, ".importing")) {
				_ = safefs.RemoveAll(p)
				return filepath.SkipDir
			}
			return nil
		})
	}
}

func scanTempStorage(dataDir string) TempStorageSummary {
	var out TempStorageSummary
	for _, sub := range []string{"downloads", "models", "engines", "ocr"} {
		root := filepath.Join(dataDir, sub)
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, e error) error {
			if e != nil || p == root {
				return nil
			}
			name := d.Name()
			if d.IsDir() && (strings.HasSuffix(name, ".staging") || strings.HasSuffix(name, ".importing")) {
				out.StagingCount++
				out.StagingBytes += dirSize(p)
				return filepath.SkipDir
			}
			if !d.IsDir() && strings.HasSuffix(name, ".part") {
				if info, err := d.Info(); err == nil {
					out.PartialCount++
					out.PartialBytes += info.Size()
				}
			}
			return nil
		})
	}
	out.TotalBytes = out.PartialBytes + out.StagingBytes
	return out
}

func cleanupTempStorage(dataDir string, includePartials bool) int64 {
	var freed int64
	for _, sub := range []string{"downloads", "models", "engines", "ocr"} {
		root := filepath.Join(dataDir, sub)
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, e error) error {
			if e != nil || p == root {
				return nil
			}
			name := d.Name()
			if d.IsDir() && (strings.HasSuffix(name, ".staging") || strings.HasSuffix(name, ".importing")) {
				sz := dirSize(p)
				if safefs.RemoveAll(p) == nil {
					freed += sz
				}
				return filepath.SkipDir
			}
			if includePartials && !d.IsDir() && strings.HasSuffix(name, ".part") {
				if info, err := d.Info(); err == nil {
					sz := info.Size()
					if safefs.Remove(p) == nil {
						freed += sz
					}
				}
			}
			return nil
		})
	}
	return freed
}

func (a *App) storageTemp(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, scanTempStorage(a.dataDir))
}

func (a *App) storageCleanup(w http.ResponseWriter, r *http.Request) {
	if conflict, ok := a.exclusiveTaskConflict("storage_cleanup"); ok {
		failTaskConflict(w, conflict)
		return
	}
	var req struct {
		IncludePartials *bool `json:"include_partials"`
	}
	if r.ContentLength > 0 {
		if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
			fail(w, status, code)
			return
		}
	}
	inc := true
	if req.IncludePartials != nil {
		inc = *req.IncludePartials
	}
	freed := cleanupTempStorage(a.dataDir, inc)
	temp := scanTempStorage(a.dataDir)
	a.root().setTempStorageCache(temp)
	writeJSON(w, 200, map[string]any{
		"ok":          true,
		"freed_bytes": freed,
		"temp":        temp,
	})
}
