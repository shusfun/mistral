package safefs

import (
	"errors"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
)

const (
	// EnvSandboxRoot is set by internal/testsandbox.Main to the process-exclusive temp root.
	EnvSandboxRoot = "MISTRAL_TEST_SANDBOX_ROOT"
	// SandboxPrefix marks temp roots created by internal/testsandbox.Main.
	SandboxPrefix = "mistral-test-sandbox-"
)

var (
	ErrTestSandboxMissing         = errors.New("safefs: 测试未经沙箱入口启动（缺少 MISTRAL_TEST_SANDBOX_ROOT）")
	ErrOutsideSandbox             = errors.New("safefs: 测试模式下拒绝操作临时根之外的路径")
	ErrTrashBlocked               = errors.New("safefs: 测试模式下拒绝回收站操作")
	ErrRegistryWriteBlocked       = errors.New("safefs: 测试模式下拒绝写入注册表")
	ErrUnsafePath                 = errors.New("safefs: 测试模式下拒绝不安全路径")
	ErrPluginModeAutostartBlocked = errors.New("safefs: 插件模式下禁止写入开机自启")
	pluginMode                    atomic.Bool
)

func IsTestMode() bool { return testing.Testing() || buildTagSandbox }

func SetPluginMode(v bool) { pluginMode.Store(v) }
func IsPluginMode() bool   { return pluginMode.Load() }

func IsGuardError(err error) bool {
	return errors.Is(err, ErrTestSandboxMissing) ||
		errors.Is(err, ErrOutsideSandbox) ||
		errors.Is(err, ErrTrashBlocked) ||
		errors.Is(err, ErrRegistryWriteBlocked) ||
		errors.Is(err, ErrUnsafePath) ||
		errors.Is(err, ErrPluginModeAutostartBlocked)
}

func isWindowsRunKeyPath(subKey string) bool {
	norm := strings.ToLower(strings.Trim(strings.ReplaceAll(subKey, "/", `\`), `\`))
	return norm == `software\microsoft\windows\currentversion\run` ||
		strings.HasPrefix(norm, `software\microsoft\windows\currentversion\run\`) ||
		norm == `software\microsoft\windows\currentversion\runonce` ||
		strings.HasPrefix(norm, `software\microsoft\windows\currentversion\runonce\`)
}

func isLaunchAgentsPath(p string) bool {
	norm := strings.ToLower(strings.ReplaceAll(p, `\`, "/"))
	return strings.Contains(norm, "/library/launchagents/") ||
		strings.HasSuffix(norm, "/library/launchagents")
}

func ValidateLaunchAgentsWrite(target string) error {
	if IsPluginMode() && isLaunchAgentsPath(target) {
		return ErrPluginModeAutostartBlocked
	}
	return nil
}

func hasUnsafePrefix(raw string) bool {
	if strings.ContainsRune(raw, 0) {
		return true
	}
	if strings.HasPrefix(raw, `\\?\`) || strings.HasPrefix(raw, `\\.\`) ||
		strings.HasPrefix(raw, `//?/`) || strings.HasPrefix(raw, `//./`) {
		return true
	}
	if strings.HasPrefix(raw, `\\`) || strings.HasPrefix(raw, `//`) {
		return true
	}
	return false
}

func isAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isWinDriveAbs(p string) bool {
	return len(p) >= 3 && isAlpha(p[0]) && p[1] == ':' && p[2] == '\\'
}

func cleanWinPath(p string) string {
	p = strings.ReplaceAll(p, "/", `\`)
	if !isWinDriveAbs(p) {
		return p
	}
	drive := p[:2]
	rest := strings.ReplaceAll(p[2:], `\`, "/")
	cleaned := path.Clean(rest)
	if !strings.HasPrefix(cleaned, "/") {
		cleaned = "/" + cleaned
	}
	return drive + strings.ReplaceAll(cleaned, "/", `\`)
}

func parentPure(p string, windowsStyle bool) string {
	if windowsStyle {
		p = cleanWinPath(p)
		if !isWinDriveAbs(p) {
			return p
		}
		if len(p) == 3 {
			return p
		}
		trimmed := strings.TrimRight(p, `\`)
		idx := strings.LastIndexByte(trimmed, '\\')
		if idx <= 2 {
			return p[:3]
		}
		return trimmed[:idx]
	}
	return path.Dir(p)
}

func basePure(p string, windowsStyle bool) string {
	if windowsStyle {
		trimmed := strings.TrimRight(p, `\`)
		if len(trimmed) <= 2 {
			return ""
		}
		idx := strings.LastIndexByte(trimmed, '\\')
		if idx < 0 {
			return trimmed
		}
		return trimmed[idx+1:]
	}
	return path.Base(p)
}

func joinPure(base string, tails []string, windowsStyle bool) string {
	if windowsStyle {
		out := strings.TrimRight(base, `\`)
		if len(out) == 2 && out[1] == ':' {
			out += `\`
		}
		for i := len(tails) - 1; i >= 0; i-- {
			if strings.HasSuffix(out, `\`) {
				out += tails[i]
			} else {
				out += `\` + tails[i]
			}
		}
		return cleanWinPath(out)
	}
	parts := []string{base}
	for i := len(tails) - 1; i >= 0; i-- {
		parts = append(parts, tails[i])
	}
	return path.Clean(path.Join(parts...))
}

func isWithinClean(target, root string, windowsStyle bool) bool {
	if windowsStyle {
		t := strings.ToLower(cleanWinPath(target))
		r := strings.ToLower(cleanWinPath(root))
		if !isWinDriveAbs(t) || !isWinDriveAbs(r) {
			return false
		}
		if t[:2] != r[:2] {
			return false
		}
		rTrim := strings.TrimRight(r, `\`)
		if len(rTrim) == 2 {
			return len(t) > 3 && strings.HasPrefix(t, rTrim+`\`)
		}
		return strings.HasPrefix(t, rTrim+`\`)
	}
	t := path.Clean(strings.ReplaceAll(target, `\`, "/"))
	r := path.Clean(strings.ReplaceAll(root, `\`, "/"))
	if !strings.HasPrefix(t, "/") || !strings.HasPrefix(r, "/") {
		return false
	}
	if r == "/" {
		return t != "/" && strings.HasPrefix(t, "/")
	}
	return strings.HasPrefix(t, r+"/")
}

func CheckTrashPathPure(rawTarget string) error {
	normalized := strings.ReplaceAll(rawTarget, `\`, "/")
	parts := strings.Split(strings.ToLower(normalized), "/")
	filtered := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg != "" {
			filtered = append(filtered, seg)
		}
	}
	for i, seg := range filtered {
		if seg == "$recycle.bin" || seg == ".trash" || seg == ".trashes" {
			return ErrTrashBlocked
		}
		if seg == ".local" && i+2 < len(filtered) && filtered[i+1] == "share" && filtered[i+2] == "trash" {
			return ErrTrashBlocked
		}
	}
	return nil
}

func resolveWithAncestors(cleaned string, windowsStyle bool, resolveExisting func(string) (string, error)) (string, error) {
	if resolveExisting == nil {
		return cleaned, nil
	}
	cur := cleaned
	var tails []string
	for {
		resolved, err := resolveExisting(cur)
		if err == nil {
			if hasUnsafePrefix(resolved) {
				return "", ErrUnsafePath
			}
			return joinPure(resolved, tails, windowsStyle), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		parent := parentPure(cur, windowsStyle)
		if parent == cur {
			return "", ErrOutsideSandbox
		}
		seg := basePure(cur, windowsStyle)
		if seg != "" {
			tails = append(tails, seg)
		}
		cur = parent
	}
}

func CheckPathPure(rawTarget, rawRoot string, windowsStyle bool, resolveExisting func(string) (string, error)) error {
	if rawRoot == "" {
		return ErrTestSandboxMissing
	}
	if rawTarget == "" {
		return ErrUnsafePath
	}
	if hasUnsafePrefix(rawTarget) || hasUnsafePrefix(rawRoot) {
		return ErrUnsafePath
	}
	if err := CheckTrashPathPure(rawTarget); err != nil {
		return err
	}
	var cleanedTarget, cleanedRoot string
	if windowsStyle {
		cleanedTarget = cleanWinPath(rawTarget)
		cleanedRoot = cleanWinPath(rawRoot)
		if !isWinDriveAbs(cleanedTarget) || !isWinDriveAbs(cleanedRoot) {
			return ErrOutsideSandbox
		}
	} else {
		cleanedTarget = path.Clean(strings.ReplaceAll(rawTarget, `\`, "/"))
		cleanedRoot = path.Clean(strings.ReplaceAll(rawRoot, `\`, "/"))
		if !strings.HasPrefix(cleanedTarget, "/") || !strings.HasPrefix(cleanedRoot, "/") {
			return ErrOutsideSandbox
		}
	}
	if err := CheckTrashPathPure(cleanedTarget); err != nil {
		return err
	}
	realRoot, err := resolveWithAncestors(cleanedRoot, windowsStyle, resolveExisting)
	if err != nil {
		return err
	}
	realTarget, err := resolveWithAncestors(cleanedTarget, windowsStyle, resolveExisting)
	if err != nil {
		return err
	}
	if err := CheckTrashPathPure(realTarget); err != nil {
		return err
	}
	if !isWithinClean(realTarget, realRoot, windowsStyle) {
		return ErrOutsideSandbox
	}
	return nil
}

func defaultResolveExisting(p string) (string, error) {
	info, err := os.Lstat(p)
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		resolved, evalErr := filepath.EvalSymlinks(p)
		if evalErr == nil {
			return resolved, nil
		}
		if errors.Is(evalErr, os.ErrNotExist) {
			linkTarget, readErr := os.Readlink(p)
			if readErr != nil {
				return "", ErrUnsafePath
			}
			if !filepath.IsAbs(linkTarget) {
				linkTarget = filepath.Join(filepath.Dir(p), linkTarget)
			}
			if hasUnsafePrefix(linkTarget) {
				return "", ErrUnsafePath
			}
			return filepath.Clean(linkTarget), nil
		}
		return "", evalErr
	}
	return filepath.EvalSymlinks(p)
}

func ValidatePath(target string) error {
	if !IsTestMode() {
		return nil
	}
	root := os.Getenv(EnvSandboxRoot)
	if root == "" {
		return ErrTestSandboxMissing
	}
	if hasUnsafePrefix(target) {
		return ErrUnsafePath
	}
	if err := CheckTrashPathPure(target); err != nil {
		return err
	}
	absTarget := target
	if !filepath.IsAbs(target) {
		var err error
		absTarget, err = filepath.Abs(target)
		if err != nil {
			return ErrUnsafePath
		}
	}
	absRoot := root
	if !filepath.IsAbs(root) {
		var err error
		absRoot, err = filepath.Abs(root)
		if err != nil {
			return ErrTestSandboxMissing
		}
	}
	return CheckPathPure(absTarget, absRoot, runtime.GOOS == "windows", defaultResolveExisting)
}

func ValidateTrashPath(target string) error {
	if !IsTestMode() {
		return nil
	}
	if os.Getenv(EnvSandboxRoot) == "" {
		return ErrTestSandboxMissing
	}
	if hasUnsafePrefix(target) {
		return ErrUnsafePath
	}
	if err := CheckTrashPathPure(target); err != nil {
		return err
	}
	return ErrTrashBlocked
}

func ValidateRegistryWrite() error {
	if !IsTestMode() {
		return nil
	}
	if os.Getenv(EnvSandboxRoot) == "" {
		return ErrTestSandboxMissing
	}
	return ErrRegistryWriteBlocked
}

func Remove(path string) error {
	if err := ValidateLaunchAgentsWrite(path); err != nil {
		return err
	}
	if err := ValidatePath(path); err != nil {
		return err
	}
	return os.Remove(path)
}

func RemoveAll(path string) error {
	if err := ValidateLaunchAgentsWrite(path); err != nil {
		return err
	}
	if err := ValidatePath(path); err != nil {
		return err
	}
	return os.RemoveAll(path)
}

func Rename(oldpath, newpath string) error {
	if err := ValidateLaunchAgentsWrite(newpath); err != nil {
		return err
	}
	if err := ValidatePath(oldpath); err != nil {
		return err
	}
	if err := ValidatePath(newpath); err != nil {
		return err
	}
	return os.Rename(oldpath, newpath)
}

func WriteFile(name string, data []byte, perm os.FileMode) error {
	if err := ValidateLaunchAgentsWrite(name); err != nil {
		return err
	}
	if err := ValidatePath(name); err != nil {
		return err
	}
	return os.WriteFile(name, data, perm)
}

func Trash(path string) error {
	if !IsTestMode() {
		return errors.New("safefs: trash operation not implemented")
	}
	return ValidateTrashPath(path)
}

// RemoveSandboxRoot deletes only the process-exclusive temp root created by testsandbox.Main.
func RemoveSandboxRoot(root string) error {
	if !IsTestMode() {
		return nil
	}
	envRoot := os.Getenv(EnvSandboxRoot)
	if envRoot == "" {
		return ErrTestSandboxMissing
	}
	if root == "" || hasUnsafePrefix(root) || hasUnsafePrefix(envRoot) {
		return ErrUnsafePath
	}
	if err := CheckTrashPathPure(root); err != nil {
		return err
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return ErrUnsafePath
	}
	absEnv, err := filepath.Abs(envRoot)
	if err != nil {
		return ErrTestSandboxMissing
	}
	realRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	realEnv, err := filepath.EvalSymlinks(absEnv)
	if err != nil {
		return ErrOutsideSandbox
	}
	if !strings.HasPrefix(filepath.Base(realRoot), SandboxPrefix) {
		return ErrOutsideSandbox
	}
	same := realRoot == realEnv
	if runtime.GOOS == "windows" {
		same = strings.EqualFold(realRoot, realEnv)
	}
	if !same {
		return ErrOutsideSandbox
	}
	if err := CheckTrashPathPure(realRoot); err != nil {
		return err
	}
	return os.RemoveAll(realRoot)
}
