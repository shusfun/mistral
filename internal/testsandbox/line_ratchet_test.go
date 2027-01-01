package testsandbox

import (
	"bytes"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

const (
	maxGoSourceLines      = 700
	goLineGrowthThreshold = 550
	lineGrowthBaselineRel = "scripts/line-growth-baseline.txt"
)

var goLineScanRoots = []string{"cmd", "internal", "scripts"}

var lineScanSkipDirs = map[string]bool{
	".git":         true,
	".tmp":         true,
	"node_modules": true,
	"bin":          true,
	"dist":         true,
	"extdist":      true,
}

func countGoFileLines(data []byte) int {
	if len(data) == 0 {
		return 0
	}
	n := bytes.Count(data, []byte{'\n'})
	if data[len(data)-1] != '\n' {
		n++
	}
	return n
}

func collectGoLineCounts(root string) (map[string]int, error) {
	counts := make(map[string]int)
	for _, relRoot := range goLineScanRoots {
		absRoot := filepath.Join(root, relRoot)
		if _, err := os.Stat(absRoot); os.IsNotExist(err) {
			continue
		}
		err := filepath.WalkDir(absRoot, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if lineScanSkipDirs[d.Name()] {
					return filepath.SkipDir
				}
				return nil
			}
			name := d.Name()
			if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") || strings.HasSuffix(name, ".gen.go") {
				return nil
			}
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			rel, err := filepath.Rel(root, path)
			if err != nil {
				return err
			}
			counts[filepath.ToSlash(rel)] = countGoFileLines(data)
			return nil
		})
		if err != nil {
			return nil, fmt.Errorf("walk %s: %w", relRoot, err)
		}
	}
	return counts, nil
}

func parseLineGrowthBaseline(data []byte) (map[string]int, error) {
	baseline := make(map[string]int)
	for i, raw := range strings.Split(string(data), "\n") {
		line := strings.TrimSuffix(raw, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) != 2 {
			return nil, fmt.Errorf("baseline line %d invalid format (expected <lines>\\t<path>): %q", i+1, line)
		}
		count, err := strconv.Atoi(parts[0])
		if err != nil || count <= 0 {
			return nil, fmt.Errorf("baseline line %d invalid line count: %q", i+1, parts[0])
		}
		relPath := parts[1]
		if relPath == "" || strings.TrimSpace(relPath) != relPath || strings.Contains(relPath, `\`) || strings.HasPrefix(relPath, "/") || strings.Contains(relPath, "..") {
			return nil, fmt.Errorf("baseline line %d invalid path: %q", i+1, relPath)
		}
		if _, dup := baseline[relPath]; dup {
			return nil, fmt.Errorf("baseline line %d duplicate path: %q", i+1, relPath)
		}
		baseline[relPath] = count
	}
	return baseline, nil
}

func checkLineGrowth(actual, baseline map[string]int, threshold int) []string {
	seen := make(map[string]bool, len(actual)+len(baseline))
	paths := make([]string, 0, len(actual)+len(baseline))
	for p := range actual {
		if !seen[p] {
			seen[p] = true
			paths = append(paths, p)
		}
	}
	for p := range baseline {
		if !seen[p] {
			seen[p] = true
			paths = append(paths, p)
		}
	}
	sort.Strings(paths)

	var violations []string
	for _, p := range paths {
		cur, exists := actual[p]
		base, inBaseline := baseline[p]
		switch {
		case inBaseline && !exists:
			violations = append(violations, fmt.Sprintf("%s: deleted (baseline %d); remove via go run ./scripts/refresh_line_baseline.go", p, base))
		case inBaseline && cur > base:
			violations = append(violations, fmt.Sprintf("%s: %d lines > baseline %d; files over %d lines may only shrink, split first", p, cur, base, threshold))
		case inBaseline && cur <= threshold:
			violations = append(violations, fmt.Sprintf("%s: %d lines <= %d (baseline %d); remove via go run ./scripts/refresh_line_baseline.go", p, cur, threshold, base))
		case inBaseline && cur < base:
			violations = append(violations, fmt.Sprintf("%s: %d lines < baseline %d; tighten baseline via go run ./scripts/refresh_line_baseline.go", p, cur, base))
		case !inBaseline && exists && cur > threshold:
			violations = append(violations, fmt.Sprintf("%s: %d lines > %d and not in baseline; split to <= %d lines", p, cur, threshold, threshold))
		}
	}
	return violations
}

func TestGoFileLineLimit(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	counts, err := collectGoLineCounts(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(counts) == 0 {
		t.Fatal("no non-test non-generated .go files found")
	}
	var paths []string
	for p, n := range counts {
		if n > maxGoSourceLines {
			paths = append(paths, p)
		}
	}
	sort.Strings(paths)
	if len(paths) > 0 {
		lines := make([]string, 0, len(paths))
		for _, p := range paths {
			lines = append(lines, fmt.Sprintf("%s (%d lines)", p, counts[p]))
		}
		t.Fatalf("Go source files exceeding %d-line limit (%d):\n%s", maxGoSourceLines, len(lines), strings.Join(lines, "\n"))
	}
}

func TestGoFileLineGrowthRatchet(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	baselinePath := filepath.Join(root, filepath.FromSlash(lineGrowthBaselineRel))
	goBaseline := make(map[string]int)
	if data, err := os.ReadFile(baselinePath); err == nil {
		allBaseline, parseErr := parseLineGrowthBaseline(data)
		if parseErr != nil {
			t.Fatalf("parse %s: %v", lineGrowthBaselineRel, parseErr)
		}
		for p, n := range allBaseline {
			if strings.HasSuffix(p, ".go") {
				goBaseline[p] = n
			}
		}
	} else if !os.IsNotExist(err) {
		t.Fatalf("read %s: %v", lineGrowthBaselineRel, err)
	} else {
		t.Logf("baseline %s not found; evaluating all files against threshold %d", lineGrowthBaselineRel, goLineGrowthThreshold)
	}

	actual, err := collectGoLineCounts(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(actual) == 0 {
		t.Fatal("no non-test non-generated .go files found")
	}
	if violations := checkLineGrowth(actual, goBaseline, goLineGrowthThreshold); len(violations) > 0 {
		t.Fatalf("Go line-growth ratchet failed (%d violation(s), threshold %d):\n%s",
			len(violations), goLineGrowthThreshold, strings.Join(violations, "\n"))
	}
}

func TestParseAndCheckGoLineGrowthLogic(t *testing.T) {
	t.Parallel()
	parsed, err := parseLineGrowthBaseline([]byte("560\tinternal/a.go\r\n580\tinternal/b.go\n\n"))
	if err != nil {
		t.Fatalf("valid baseline parse failed: %v", err)
	}
	if parsed["internal/a.go"] != 560 || parsed["internal/b.go"] != 580 || len(parsed) != 2 {
		t.Fatalf("unexpected parsed baseline: %#v", parsed)
	}
	for _, bad := range []string{
		"badline",
		"0\tinternal/a.go",
		"-1\tinternal/a.go",
		"abc\tinternal/a.go",
		"560\tinternal\\a.go",
		"560\t/internal/a.go",
		"560\t../a.go",
		"560\tinternal/a.go\n561\tinternal/a.go",
	} {
		if _, err := parseLineGrowthBaseline([]byte(bad)); err == nil {
			t.Errorf("expected error for invalid baseline %q", bad)
		}
	}

	actual := map[string]int{
		"internal/same.go":     560,
		"internal/ok_small.go": 550,
		"internal/grew.go":     571,
		"internal/shrank.go":   560,
		"internal/dropped.go":  550,
		"internal/new_big.go":  551,
	}
	baseline := map[string]int{
		"internal/same.go":    560,
		"internal/grew.go":    570,
		"internal/shrank.go":  565,
		"internal/dropped.go": 555,
		"internal/deleted.go": 580,
	}
	got := checkLineGrowth(actual, baseline, 550)
	if len(got) != 5 {
		t.Fatalf("expected 5 violations, got %d:\n%s", len(got), strings.Join(got, "\n"))
	}
	want := []struct {
		file string
		hint string
	}{
		{"internal/deleted.go", "deleted"},
		{"internal/dropped.go", "remove"},
		{"internal/grew.go", "only shrink"},
		{"internal/new_big.go", "not in baseline"},
		{"internal/shrank.go", "tighten"},
	}
	for i, w := range want {
		if !strings.Contains(got[i], w.file) || !strings.Contains(got[i], w.hint) {
			t.Errorf("violation %d = %q, want file=%q hint=%q", i, got[i], w.file, w.hint)
		}
	}
}
