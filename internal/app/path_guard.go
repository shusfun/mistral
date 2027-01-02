package app

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

var windowsReservedNames = map[string]bool{
	"CON": true, "PRN": true, "AUX": true, "NUL": true,
	"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true,
	"COM6": true, "COM7": true, "COM8": true, "COM9": true,
	"LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true,
	"LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
}

func pathHasForbiddenComponent(raw string) bool {
	if strings.ContainsRune(raw, '\x00') {
		return true
	}
	// Reject UNC / Windows device prefixes (\\server\share, \\?\..., \\.\..., //server/share, mixed slashes).
	if len(raw) >= 2 && (raw[0] == '\\' || raw[0] == '/') && (raw[1] == '\\' || raw[1] == '/') {
		return true
	}
	if runtime.GOOS == "windows" {
		// Reject alternate data streams (colon outside drive prefix C:).
		rest := raw
		if len(rest) >= 2 && rest[1] == ':' {
			rest = rest[2:]
		}
		if strings.ContainsRune(rest, ':') {
			return true
		}
	}
	// Inspect raw segments BEFORE filepath.Clean so ".." is strictly rejected rather than folded.
	for _, seg := range strings.FieldsFunc(raw, func(r rune) bool { return r == '/' || r == '\\' }) {
		if seg == ".." {
			return true
		}
		if runtime.GOOS == "windows" {
			base := strings.ToUpper(strings.TrimRight(seg, ". "))
			if dot := strings.IndexByte(base, '.'); dot >= 0 {
				base = strings.TrimRight(base[:dot], " ")
			}
			if windowsReservedNames[base] {
				return true
			}
		}
	}
	return false
}

func isWithinDir(target, blocked string) bool {
	if strings.TrimSpace(blocked) == "" {
		return false
	}
	tClean := filepath.Clean(target)
	bClean := filepath.Clean(blocked)
	if runtime.GOOS == "windows" {
		tClean = strings.ToLower(tClean)
		bClean = strings.ToLower(bClean)
	}
	if tClean == bClean {
		return true
	}
	sep := string(filepath.Separator)
	if !strings.HasSuffix(bClean, sep) {
		bClean += sep
	}
	return strings.HasPrefix(tClean, bClean)
}

func isSensitiveLocalPathDirs(candidate string, blockedDirs []string, allowDir bool) bool {
	checkBlocked := func(blocked string) bool {
		if isWithinDir(candidate, blocked) {
			return true
		}
		if allowDir && isWithinDir(blocked, candidate) {
			return true
		}
		return false
	}
	for _, dir := range blockedDirs {
		if dir == "" {
			continue
		}
		if checkBlocked(dir) {
			return true
		}
		if resolvedDir, err := filepath.EvalSymlinks(dir); err == nil && checkBlocked(resolvedDir) {
			return true
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		for _, blocked := range []string{
			filepath.Join(home, ".ssh"),
			filepath.Join(home, ".gemini", "tmp"),
		} {
			if checkBlocked(blocked) {
				return true
			}
			if resolvedBlocked, rerr := filepath.EvalSymlinks(blocked); rerr == nil && checkBlocked(resolvedBlocked) {
				return true
			}
		}
	}
	return false
}

// validateReadableLocalPathDirs enforces ADR 0152 readable-path semantics against all storage roots.
func validateReadableLocalPathDirs(rawPath string, allowDir bool, blockedDirs ...string) (string, os.FileInfo, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || !filepath.IsAbs(trimmed) || pathHasForbiddenComponent(trimmed) {
		return "", nil, errors.New("invalid_local_path")
	}
	clean := filepath.Clean(trimmed)
	if filepath.Dir(clean) == clean {
		return "", nil, errors.New("invalid_local_path")
	}
	if isSensitiveLocalPathDirs(clean, blockedDirs, allowDir) {
		return "", nil, errors.New("path_forbidden")
	}
	linfo, err := os.Lstat(clean)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil, os.ErrNotExist
		}
		return "", nil, errors.New("invalid_local_path")
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		return "", nil, errors.New("symlink_unsupported")
	}
	if linfo.IsDir() {
		if !allowDir {
			return "", nil, errors.New("invalid_local_path")
		}
	} else if !linfo.Mode().IsRegular() {
		return "", nil, errors.New("invalid_local_path")
	}
	resolved, err := filepath.EvalSymlinks(clean)
	if err != nil {
		return "", nil, errors.New("invalid_local_path")
	}
	if filepath.Dir(resolved) == resolved || isSensitiveLocalPathDirs(resolved, blockedDirs, allowDir) {
		return "", nil, errors.New("path_forbidden")
	}
	return resolved, linfo, nil
}

// validateReadableLocalPath enforces ADR 0152 readable-path semantics on core HTTP local-path inputs:
// absolute path, no traversal/UNC/device/ADS/reserved names, not filesystem root, no leaf symlink,
// and neither raw nor symlink-resolved path overlapping ~/.ssh, ~/.gemini/tmp, or mistral dataDir.
func validateReadableLocalPath(rawPath string, allowDir bool, dataDir string) (string, os.FileInfo, error) {
	return validateReadableLocalPathDirs(rawPath, allowDir, dataDir)
}

// openValidatedLocalFileDirs opens a validated regular local file and re-checks f.Stat() to defend against TOCTOU.
func openValidatedLocalFileDirs(rawPath string, maxBytes int64, blockedDirs ...string) (*os.File, os.FileInfo, error) {
	resolved, _, err := validateReadableLocalPathDirs(rawPath, false, blockedDirs...)
	if err != nil {
		return nil, nil, err
	}
	f, err := os.Open(resolved)
	if err != nil {
		return nil, nil, err
	}
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || fi.Size() <= 0 || fi.Size() > maxBytes {
		_ = f.Close()
		return nil, nil, errors.New("invalid_local_path")
	}
	return f, fi, nil
}

// openValidatedLocalFile opens a validated regular local file and re-checks f.Stat() to defend against TOCTOU.
func openValidatedLocalFile(rawPath, dataDir string, maxBytes int64) (*os.File, os.FileInfo, error) {
	return openValidatedLocalFileDirs(rawPath, maxBytes, dataDir)
}

type strictLimitReader struct {
	r         io.Reader
	remaining int64
}

func newStrictLimitReader(r io.Reader, limit int64) io.Reader {
	return &strictLimitReader{r: r, remaining: limit}
}

func (s *strictLimitReader) Read(p []byte) (int, error) {
	if s.remaining <= 0 {
		var probe [1]byte
		n, err := s.r.Read(probe[:])
		if n > 0 {
			return 0, errors.New("payload_too_large")
		}
		if err != nil {
			return 0, err
		}
		return 0, io.EOF
	}
	if int64(len(p)) > s.remaining {
		p = p[:s.remaining]
	}
	n, err := s.r.Read(p)
	s.remaining -= int64(n)
	return n, err
}
