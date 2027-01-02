package app

import (
	"errors"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

var knownRelocateSegments = []string{
	"engines/",
	"models/",
}

func isAbsAnyOS(p string) bool {
	if p == "" {
		return false
	}
	if filepath.IsAbs(p) || strings.HasPrefix(p, "/") || strings.HasPrefix(p, `\`) {
		return true
	}
	return len(p) >= 3 &&
		((p[0] >= 'a' && p[0] <= 'z') || (p[0] >= 'A' && p[0] <= 'Z')) &&
		p[1] == ':' &&
		(p[2] == '\\' || p[2] == '/')
}

func withinDirRel(target, dataDir string) (string, bool) {
	if !filepath.IsAbs(target) || !filepath.IsAbs(dataDir) {
		return "", false
	}
	absDir := filepath.Clean(dataDir)
	absTarget := filepath.Clean(target)
	if runtime.GOOS == "windows" {
		if len(absDir) < 2 || len(absTarget) < 2 || !strings.EqualFold(absDir[:2], absTarget[:2]) {
			return "", false
		}
		dirCmp := strings.ToLower(absDir)
		tgtCmp := strings.ToLower(absTarget)
		if tgtCmp == dirCmp {
			return "", false
		}
		prefix := dirCmp
		if !strings.HasSuffix(prefix, string(filepath.Separator)) {
			prefix += string(filepath.Separator)
		}
		if !strings.HasPrefix(tgtCmp, prefix) {
			return "", false
		}
		rel := absTarget[len(prefix):]
		if rel == "" {
			return "", false
		}
		return filepath.ToSlash(rel), true
	}
	rel, err := filepath.Rel(absDir, absTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

func hasDotDotSegment(rel string) bool {
	for _, seg := range strings.Split(rel, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

// remapByKnownSegment selects the LAST engines/ or models/ segment from raw,
// rejects any ".." segment before cleaning, and remaps only if the target exists in dataDir.
func remapByKnownSegment(raw, dataDir string) (string, bool) {
	norm := strings.ReplaceAll(raw, `\`, "/")
	bestStart := -1
	bestSeg := ""
	for _, seg := range knownRelocateSegments {
		if idx := strings.LastIndex(norm, "/"+seg); idx >= 0 {
			start := idx + 1
			if start > bestStart {
				bestStart = start
				bestSeg = seg
			}
		} else if strings.HasPrefix(norm, seg) && bestStart < 0 {
			bestStart = 0
			bestSeg = seg
		}
	}
	if bestStart < 0 {
		return "", false
	}
	rawRel := norm[bestStart:]
	if hasDotDotSegment(rawRel) {
		return "", false
	}
	cleanRel := path.Clean(rawRel)
	if !strings.HasPrefix(cleanRel, bestSeg) || len(cleanRel) <= len(bestSeg) {
		return "", false
	}
	cand := filepath.Join(dataDir, filepath.FromSlash(cleanRel))
	if _, ok := withinDirRel(cand, dataDir); !ok {
		return "", false
	}
	if _, err := os.Stat(cand); err == nil {
		return cand, true
	}
	return "", false
}

func tierDirForRel(rel string, dirs StorageDirs) string {
	norm := strings.ReplaceAll(rel, `\`, "/")
	switch {
	case strings.HasPrefix(norm, "engines/") || norm == "engines" || strings.HasPrefix(norm, "ocr/") || norm == "ocr":
		if dirs.Runtime != "" {
			return dirs.Runtime
		}
	case strings.HasPrefix(norm, "models/") || norm == "models" || strings.HasPrefix(norm, "hf-cache/") || norm == "hf-cache" || strings.HasPrefix(norm, "downloads/") || norm == "downloads":
		if dirs.Models != "" {
			return dirs.Models
		}
	}
	return dirs.Hot
}

func resolveStoredPathDirs(raw string, dirs StorageDirs) (resolved string, changed bool) {
	if raw == "" {
		return "", false
	}
	if isAbsAnyOS(raw) {
		for _, root := range dirs.unique() {
			if rel, ok := withinDirRel(raw, root); ok {
				return filepath.Clean(raw), raw != rel
			}
		}
		// Never remap if the original path still exists (or fails for non-ENOENT reasons).
		if _, err := os.Stat(raw); !errors.Is(err, os.ErrNotExist) {
			return raw, false
		}
		for _, root := range []string{dirs.Runtime, dirs.Models, dirs.Hot} {
			if root == "" {
				continue
			}
			if remapped, ok := remapByKnownSegment(raw, root); ok {
				return remapped, true
			}
		}
		return raw, false
	}
	cleanRel := filepath.Clean(filepath.FromSlash(raw))
	if cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) {
		return raw, false
	}
	primary := tierDirForRel(raw, dirs)
	cand := filepath.Join(primary, cleanRel)
	if _, ok := withinDirRel(cand, primary); !ok {
		return raw, false
	}
	if _, err := os.Stat(cand); err == nil {
		return cand, false
	}
	for _, fallback := range dirs.unique() {
		if fallback == primary {
			continue
		}
		fc := filepath.Join(fallback, cleanRel)
		if _, ok := withinDirRel(fc, fallback); !ok {
			continue
		}
		if _, err := os.Stat(fc); err == nil {
			return fc, false
		}
	}
	return cand, false
}

func toStoredPathDirs(p string, dirs StorageDirs) string {
	if p == "" {
		return ""
	}
	if !isAbsAnyOS(p) {
		if hasDotDotSegment(strings.ReplaceAll(p, `\`, "/")) {
			return p
		}
		cleanRel := path.Clean(strings.ReplaceAll(p, `\`, "/"))
		if cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, "../") {
			return p
		}
		return cleanRel
	}
	for _, root := range dirs.unique() {
		if rel, ok := withinDirRel(p, root); ok {
			return rel
		}
	}
	return p
}

func resolveStoredPath(raw, dataDir string) (resolved string, changed bool) {
	return resolveStoredPathDirs(raw, StorageDirs{Hot: dataDir, Runtime: dataDir, Models: dataDir})
}

func toStoredPath(p, dataDir string) string {
	return toStoredPathDirs(p, StorageDirs{Hot: dataDir, Runtime: dataDir, Models: dataDir})
}

func resolvePersistedPathsDirs(ps *persistedState, dirs StorageDirs) bool {
	changed := false
	var c bool
	if ps.Config.Engine, c = resolveStoredPathDirs(ps.Config.Engine, dirs); c {
		changed = true
	}
	if ps.Config.PreviousEngine, c = resolveStoredPathDirs(ps.Config.PreviousEngine, dirs); c {
		changed = true
	}
	for i := range ps.Installed {
		if ps.Installed[i].Path, c = resolveStoredPathDirs(ps.Installed[i].Path, dirs); c {
			changed = true
		}
	}
	return changed
}

func relativizePersistedPathsDirs(ps *persistedState, dirs StorageDirs) {
	ps.Config.Engine = toStoredPathDirs(ps.Config.Engine, dirs)
	ps.Config.PreviousEngine = toStoredPathDirs(ps.Config.PreviousEngine, dirs)
	for i := range ps.Installed {
		ps.Installed[i].Path = toStoredPathDirs(ps.Installed[i].Path, dirs)
	}
}

func resolvePersistedPaths(ps *persistedState, dataDir string) bool {
	return resolvePersistedPathsDirs(ps, StorageDirs{Hot: dataDir, Runtime: dataDir, Models: dataDir})
}

func relativizePersistedPaths(ps *persistedState, dataDir string) {
	relativizePersistedPathsDirs(ps, StorageDirs{Hot: dataDir, Runtime: dataDir, Models: dataDir})
}
