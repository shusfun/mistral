package app

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/shusfun/mistral/internal/safefs"
)

//go:embed all:extdist
var bundledExtensionFS embed.FS

func resolveExtensionInstallDir(dataDir string) string {
	if dataDir != "" {
		absDir, err := filepath.Abs(dataDir)
		defaultDir, defErr := resolveDataDir("")
		if err == nil && defErr == nil && !sameDirPath(absDir, defaultDir) {
			return filepath.Join(absDir, "extension")
		}
	}
	if runtime.GOOS == "windows" {
		if localAppData := os.Getenv("LOCALAPPDATA"); localAppData != "" {
			return filepath.Join(localAppData, "mistral", "extension")
		}
	}
	if cfgDir, err := os.UserConfigDir(); err == nil && cfgDir != "" {
		return filepath.Join(cfgDir, "mistral", "extension")
	}
	return filepath.Join(dataDir, "extension")
}

func sameDirPath(a, b string) bool {
	ca := filepath.Clean(a)
	cb := filepath.Clean(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

func computeBundledExtensionVersion() (string, bool) {
	manifestBytes, err := bundledExtensionFS.ReadFile("extdist/manifest.json")
	if err != nil {
		return "", false
	}
	var parsed struct {
		Version string `json:"version"`
	}
	_ = json.Unmarshal(manifestBytes, &parsed)
	ver := strings.TrimSpace(parsed.Version)
	if ver == "" {
		ver = strings.TrimPrefix(Version, "v")
	}

	var files []string
	_ = fs.WalkDir(bundledExtensionFS, "extdist", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if filepath.Base(p) == ".keep" {
			return nil
		}
		files = append(files, p)
		return nil
	})
	sort.Strings(files)
	h := sha256.New()
	for _, f := range files {
		b, _ := bundledExtensionFS.ReadFile(f)
		_, _ = h.Write([]byte(f))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write(b)
	}
	return ver + "-" + hex.EncodeToString(h.Sum(nil))[:12], true
}

func (a *App) SyncBundledExtension(targetDir string) {
	if targetDir == "" {
		if a.isPluginMode() {
			return
		}
		targetDir = resolveExtensionInstallDir(a.dataDir)
	}
	a.mu.Lock()
	a.extensionInstallDir = targetDir
	a.mu.Unlock()

	bundleVer, hasBundle := computeBundledExtensionVersion()
	if !hasBundle {
		return
	}
	a.mu.Lock()
	a.extensionBundleVer = bundleVer
	a.mu.Unlock()

	markerPath := filepath.Join(targetDir, ".bundle-version")
	if existing, err := os.ReadFile(markerPath); err == nil && strings.TrimSpace(string(existing)) == bundleVer {
		if _, mErr := os.Stat(filepath.Join(targetDir, "manifest.json")); mErr == nil {
			return
		}
	}

	parentDir := filepath.Dir(targetDir)
	if err := os.MkdirAll(parentDir, 0755); err != nil {
		return
	}
	stageDir := filepath.Join(parentDir, ".extension-stage-"+randomToken()[:8])
	_ = safefs.RemoveAll(stageDir)
	if err := os.MkdirAll(stageDir, 0755); err != nil {
		return
	}
	writeErr := fs.WalkDir(bundledExtensionFS, "extdist", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel("extdist", p)
		if err != nil || rel == "." || filepath.Base(rel) == ".keep" {
			return nil
		}
		dest := filepath.Join(stageDir, rel)
		if d.IsDir() {
			return os.MkdirAll(dest, 0755)
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0755); err != nil {
			return err
		}
		b, err := bundledExtensionFS.ReadFile(p)
		if err != nil {
			return err
		}
		return writeSyncedFile(dest, b, 0644)
	})
	if writeErr != nil {
		_ = safefs.RemoveAll(stageDir)
		return
	}
	if err := writeSyncedFile(filepath.Join(stageDir, ".bundle-version"), []byte(bundleVer+"\n"), 0644); err != nil {
		_ = safefs.RemoveAll(stageDir)
		return
	}

	backupDir := targetDir + ".prev"
	_ = safefs.RemoveAll(backupDir)
	hadOld := false
	if _, err := os.Stat(targetDir); err == nil {
		if err := safefs.Rename(targetDir, backupDir); err == nil {
			hadOld = true
		} else {
			_ = safefs.RemoveAll(stageDir)
			return
		}
	}
	if err := safefs.Rename(stageDir, targetDir); err != nil {
		_ = safefs.RemoveAll(stageDir)
		if hadOld {
			_ = safefs.Rename(backupDir, targetDir)
		}
		return
	}
	if hadOld {
		_ = safefs.RemoveAll(backupDir)
	}
}

func (a *App) ExtensionDirectory() string {
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	if root.extensionInstallDir != "" {
		return root.extensionInstallDir
	}
	if root.pluginMode {
		return ""
	}
	return resolveExtensionInstallDir(root.dataDir)
}

func (a *App) ExtensionBundleVersion() string {
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	if root.extensionBundleVer != "" {
		return root.extensionBundleVer
	}
	return strings.TrimPrefix(Version, "v")
}

func OpenFolderInFileManager(dir string) error {
	if dir == "" {
		return errors.New("directory_missing")
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("explorer.exe", dir)
	case "darwin":
		cmd = exec.Command("open", dir)
	case "linux":
		cmd = exec.Command("xdg-open", dir)
	default:
		return errors.New("platform_unsupported")
	}
	setProcess(cmd)
	return cmd.Start()
}
