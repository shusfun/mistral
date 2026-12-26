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

func resolveStoredPath(raw, dataDir string) (resolved string, changed bool) {
	if raw == "" {
		return "", false
	}
	if isAbsAnyOS(raw) {
		if rel, ok := withinDirRel(raw, dataDir); ok {
			return filepath.Clean(raw), raw != rel
		}
		// Never remap if the original path still exists (or fails for non-ENOENT reasons).
		if _, err := os.Stat(raw); !errors.Is(err, os.ErrNotExist) {
			return raw, false
		}
		if remapped, ok := remapByKnownSegment(raw, dataDir); ok {
			return remapped, true
		}
		return raw, false
	}
	cleanRel := filepath.Clean(filepath.FromSlash(raw))
	if cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) {
		return raw, false
	}
	cand := filepath.Join(dataDir, cleanRel)
	if _, ok := withinDirRel(cand, dataDir); !ok {
		return raw, false
	}
	return cand, false
}

func toStoredPath(p, dataDir string) string {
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
	if rel, ok := withinDirRel(p, dataDir); ok {
		return rel
	}
	return p
}

func resolvePersistedPaths(ps *persistedState, dataDir string) bool {
	changed := false
	var c bool
	if ps.Config.Engine, c = resolveStoredPath(ps.Config.Engine, dataDir); c {
		changed = true
	}
	if ps.Config.PreviousEngine, c = resolveStoredPath(ps.Config.PreviousEngine, dataDir); c {
		changed = true
	}
	for i := range ps.Installed {
		if ps.Installed[i].Path, c = resolveStoredPath(ps.Installed[i].Path, dataDir); c {
			changed = true
		}
	}
	return changed
}

func relativizePersistedPaths(ps *persistedState, dataDir string) {
	ps.Config.Engine = toStoredPath(ps.Config.Engine, dataDir)
	ps.Config.PreviousEngine = toStoredPath(ps.Config.PreviousEngine, dataDir)
	for i := range ps.Installed {
		ps.Installed[i].Path = toStoredPath(ps.Installed[i].Path, dataDir)
	}
}
