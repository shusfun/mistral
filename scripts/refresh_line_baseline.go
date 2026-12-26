//go:build ignore

// Tighten scripts/line-growth-baseline.txt: only shrink or remove entries, never raise or add.
// Usage: go run ./scripts/refresh_line_baseline.go
package main

import (
	"bytes"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

const lineGrowthThreshold = 550

type baselineEntry struct {
	path  string
	lines int
}

func countGoLines(data []byte) int {
	if len(data) == 0 {
		return 0
	}
	n := bytes.Count(data, []byte{'\n'})
	if data[len(data)-1] != '\n' {
		n++
	}
	return n
}

func countFrontendLines(data []byte) int {
	normalized := bytes.ReplaceAll(data, []byte("\r\n"), []byte("\n"))
	normalized = bytes.ReplaceAll(normalized, []byte{'\r'}, []byte{'\n'})
	return bytes.Count(normalized, []byte{'\n'}) + 1
}

func parseBaseline(data []byte) ([]baselineEntry, error) {
	seen := make(map[string]bool)
	var entries []baselineEntry
	for i, raw := range strings.Split(string(data), "\n") {
		line := strings.TrimSuffix(raw, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) != 2 {
			return nil, fmt.Errorf("line %d: expected <lines>\\t<path>, got %q", i+1, line)
		}
		count, err := strconv.Atoi(parts[0])
		if err != nil || count <= 0 {
			return nil, fmt.Errorf("line %d: invalid line count %q", i+1, parts[0])
		}
		relPath := parts[1]
		if relPath == "" || strings.TrimSpace(relPath) != relPath || strings.Contains(relPath, `\`) || strings.HasPrefix(relPath, "/") || strings.Contains(relPath, "..") {
			return nil, fmt.Errorf("line %d: invalid path %q", i+1, relPath)
		}
		if seen[relPath] {
			return nil, fmt.Errorf("line %d: duplicate path %q", i+1, relPath)
		}
		seen[relPath] = true
		entries = append(entries, baselineEntry{path: relPath, lines: count})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].path < entries[j].path })
	return entries, nil
}

func main() {
	rootFlag := flag.String("root", ".", "repository root directory")
	baselineFlag := flag.String("baseline", "scripts/line-growth-baseline.txt", "baseline path relative to root (or absolute)")
	flag.Parse()

	root := *rootFlag
	baselinePath := *baselineFlag
	if !filepath.IsAbs(baselinePath) {
		baselinePath = filepath.Join(root, filepath.FromSlash(baselinePath))
	}

	raw, err := os.ReadFile(baselinePath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "read baseline %s: %v\n", baselinePath, err)
		os.Exit(1)
	}
	entries, err := parseBaseline(raw)
	if err != nil {
		fmt.Fprintf(os.Stderr, "parse baseline %s: %v\n", baselinePath, err)
		os.Exit(1)
	}

	var kept []baselineEntry
	var changes []string
	var warnings []string

	for _, e := range entries {
		absPath := filepath.Join(root, filepath.FromSlash(e.path))
		data, err := os.ReadFile(absPath)
		if errors.Is(err, os.ErrNotExist) {
			changes = append(changes, fmt.Sprintf("REMOVE (deleted) %d\t%s", e.lines, e.path))
			continue
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "read %s: %v\n", e.path, err)
			os.Exit(1)
		}
		var cur int
		if strings.HasSuffix(e.path, ".go") {
			cur = countGoLines(data)
		} else {
			cur = countFrontendLines(data)
		}
		switch {
		case cur <= lineGrowthThreshold:
			changes = append(changes, fmt.Sprintf("REMOVE (%d <= %d) %d\t%s", cur, lineGrowthThreshold, e.lines, e.path))
		case cur < e.lines:
			changes = append(changes, fmt.Sprintf("TIGHTEN %d -> %d\t%s", e.lines, cur, e.path))
			kept = append(kept, baselineEntry{path: e.path, lines: cur})
		case cur > e.lines:
			warnings = append(warnings, fmt.Sprintf("KEEP (grew: %d > %d, split instead of raising baseline)\t%s", cur, e.lines, e.path))
			kept = append(kept, e)
		default:
			kept = append(kept, e)
		}
	}

	for _, w := range warnings {
		fmt.Fprintln(os.Stderr, w)
	}
	if len(changes) == 0 {
		fmt.Println("no baseline changes")
		return
	}

	var buf strings.Builder
	for _, e := range kept {
		buf.WriteString(strconv.Itoa(e.lines))
		buf.WriteByte('\t')
		buf.WriteString(e.path)
		buf.WriteByte('\n')
	}
	if err := os.WriteFile(baselinePath, []byte(buf.String()), 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "write baseline %s: %v\n", baselinePath, err)
		os.Exit(1)
	}
	for _, c := range changes {
		fmt.Println(c)
	}
	fmt.Printf("updated %s: %d change(s), %d entries remaining\n", baselinePath, len(changes), len(kept))
}
