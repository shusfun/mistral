package testsandbox

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

var deprecatedSecKeychainPattern = regexp.MustCompile(`\bSecKeychain[A-Za-z0-9_]*\b`)

// TestStaticNoDeprecatedSecKeychain enforces migration from deprecated macOS SecKeychain* APIs
// (deprecated since macOS 10.10) to SecItemCopyMatching / SecItemAdd / SecItemUpdate.
// Note: /* ... */ block comments are intentionally scanned because cgo C code resides in them.
func TestStaticNoDeprecatedSecKeychain(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	sandboxPrefix := filepath.Join("internal", "testsandbox") + string(filepath.Separator)
	var violations []string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			if lineScanSkipDirs[d.Name()] || d.Name() == "web" || d.Name() == "extension" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		if strings.HasPrefix(rel, sandboxPrefix) {
			return nil
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		for idx, line := range strings.Split(string(data), "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "//") {
				continue
			}
			if match := deprecatedSecKeychainPattern.FindString(line); match != "" {
				violations = append(violations, fmt.Sprintf("%s:%d [%s]: %s", filepath.ToSlash(rel), idx+1, match, trimmed))
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(violations)
	if len(violations) > 0 {
		t.Fatalf("found %d deprecated SecKeychain* reference(s); use SecItemCopyMatching/SecItemAdd/SecItemUpdate:\n%s",
			len(violations), strings.Join(violations, "\n"))
	}
}
