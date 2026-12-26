package testsandbox

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"testing"

	"github.com/shusfun/mistral/internal/safefs"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("cannot locate repo root (go.mod)")
		}
		dir = parent
	}
}

func isWithinRoot(target, root string) bool {
	if target == "" || root == "" {
		return false
	}
	tAbs, err := filepath.Abs(target)
	if err != nil {
		return false
	}
	rAbs, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	if realT, e := filepath.EvalSymlinks(tAbs); e == nil {
		tAbs = realT
	}
	if realR, e := filepath.EvalSymlinks(rAbs); e == nil {
		rAbs = realR
	}
	if runtime.GOOS == "windows" {
		tAbs = strings.ToLower(tAbs)
		rAbs = strings.ToLower(rAbs)
	}
	rel, err := filepath.Rel(rAbs, tAbs)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func TestEntrySandboxIsolated(t *testing.T) {
	root := os.Getenv(safefs.EnvSandboxRoot)
	if root == "" {
		t.Fatalf("missing %s: test process was not started through testsandbox.Main", safefs.EnvSandboxRoot)
	}
	if !filepath.IsAbs(root) {
		t.Fatalf("%s must be absolute, got %q", safefs.EnvSandboxRoot, root)
	}
	if !strings.HasPrefix(filepath.Base(root), safefs.SandboxPrefix) {
		t.Fatalf("%s basename must start with %q, got %q", safefs.EnvSandboxRoot, safefs.SandboxPrefix, filepath.Base(root))
	}
	requiredVars := []string{
		"APPDATA",
		"LOCALAPPDATA",
		"USERPROFILE",
		"HOME",
		"XDG_CONFIG_HOME",
		"XDG_DATA_HOME",
		"XDG_CACHE_HOME",
		"XDG_STATE_HOME",
		"XDG_RUNTIME_DIR",
		"TMP",
		"TEMP",
		"TMPDIR",
		"GOTMPDIR",
	}
	for _, k := range requiredVars {
		v := os.Getenv(k)
		if v == "" {
			t.Errorf("env %s is empty", k)
			continue
		}
		if !isWithinRoot(v, root) {
			t.Errorf("env %s=%q is not within sandbox root %q", k, v, root)
		}
	}
	if runtime.GOOS == "windows" {
		hd := os.Getenv("HOMEDRIVE")
		hp := os.Getenv("HOMEPATH")
		if hd == "" || hp == "" {
			t.Errorf("HOMEDRIVE=%q HOMEPATH=%q must both be set on Windows", hd, hp)
		} else if !isWithinRoot(hd+hp, root) {
			t.Errorf("HOMEDRIVE+HOMEPATH=%q is not within sandbox root %q", hd+hp, root)
		}
	}
	for name, fn := range map[string]func() (string, error){
		"os.UserConfigDir": os.UserConfigDir,
		"os.UserCacheDir":  os.UserCacheDir,
		"os.UserHomeDir":   os.UserHomeDir,
	} {
		val, err := fn()
		if err != nil {
			t.Errorf("%s() failed: %v", name, err)
			continue
		}
		if !isWithinRoot(val, root) {
			t.Errorf("%s()=%q is not within sandbox root %q", name, val, root)
		}
	}
	if !isWithinRoot(os.TempDir(), root) {
		t.Errorf("os.TempDir()=%q is not within sandbox root %q", os.TempDir(), root)
	}
	for _, k := range []string{"GOCACHE", "GOMODCACHE", "GOPATH"} {
		v := os.Getenv(k)
		if v == "" || !filepath.IsAbs(v) {
			t.Errorf("build cache env %s=%q must be set to an absolute path", k, v)
		}
	}
}

var bareSideEffectPatterns = []struct {
	name string
	re   *regexp.Regexp
}{
	{"os.Remove", regexp.MustCompile(`\bos\.Remove\s*\(|\bos\.Remove\b`)},
	{"os.RemoveAll", regexp.MustCompile(`\bos\.RemoveAll\s*\(|\bos\.RemoveAll\b`)},
	{"os.Rename", regexp.MustCompile(`\bos\.Rename\s*\(|\bos\.Rename\b`)},
	{"syscall_fs_delete_move", regexp.MustCompile(`\bsyscall\.(Unlink|Rmdir|Rename)\b`)},
	{"windows_fs_delete_move", regexp.MustCompile(`\bwindows\.(MoveFileEx|MoveFile|DeleteFile|RemoveDirectory)\b`)},
	{"registry_write", regexp.MustCompile(`\bregistry\.(CreateKey|DeleteKey|SET_VALUE|CREATE_SUB_KEY|ALL_ACCESS|WRITE)\b|\.(SetStringValue|SetDWordValue|SetQWordValue|SetBinaryValue|SetStringsValue|SetExpandStringValue|DeleteValue)\s*\(`)},
	{"advapi_registry_write", regexp.MustCompile(`\bReg(SetValue\w*|DeleteValue\w*|CreateKey\w*|DeleteKey\w*)\b`)},
	{"trash_api", regexp.MustCompile(`\b(SHFileOperation\w*|IFileOperation|trashItem)\b|gio\s+trash`)},
}

func TestStaticNoBareSideEffects(t *testing.T) {
	root := repoRoot(t)
	guardPrefix := filepath.Join("internal", "safefs") + string(filepath.Separator)
	sandboxPrefix := filepath.Join("internal", "testsandbox") + string(filepath.Separator)
	var violations []string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".git" || name == "node_modules" || name == "web" || name == "extension" || name == "dist" || name == "bin" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(d.Name(), ".go") {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		if strings.HasPrefix(rel, guardPrefix) || strings.HasPrefix(rel, sandboxPrefix) {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		lines := strings.Split(string(b), "\n")
		for idx, line := range lines {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "//") {
				continue
			}
			for _, pat := range bareSideEffectPatterns {
				if pat.re.MatchString(line) {
					violations = append(violations, fmt.Sprintf("%s:%d [%s]: %s", filepath.ToSlash(rel), idx+1, pat.name, trimmed))
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(violations)
	if len(violations) > 0 {
		t.Fatalf("found %d bare side-effect calls outside internal/safefs and internal/testsandbox:\n%s", len(violations), strings.Join(violations, "\n"))
	}
}

func TestStaticAllTestPackagesHaveTestMain(t *testing.T) {
	root := repoRoot(t)
	testDirs := map[string]bool{}
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".git" || name == "node_modules" || name == "web" || name == "extension" || name == "dist" || name == "bin" {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasSuffix(d.Name(), "_test.go") {
			testDirs[filepath.Dir(p)] = true
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var missing []string
	var dirs []string
	for d := range testDirs {
		dirs = append(dirs, d)
	}
	sort.Strings(dirs)
	fset := token.NewFileSet()
	for _, d := range dirs {
		rel, _ := filepath.Rel(root, d)
		entries, err := os.ReadDir(d)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, ent := range entries {
			if ent.IsDir() || !strings.HasSuffix(ent.Name(), "_test.go") {
				continue
			}
			file, err := parser.ParseFile(fset, filepath.Join(d, ent.Name()), nil, 0)
			if err != nil {
				t.Fatalf("parse %s/%s: %v", rel, ent.Name(), err)
			}
			for _, decl := range file.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Recv != nil || fn.Name.Name != "TestMain" {
					continue
				}
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					call, ok := n.(*ast.CallExpr)
					if !ok {
						return true
					}
					sel, ok := call.Fun.(*ast.SelectorExpr)
					if !ok {
						return true
					}
					ident, ok := sel.X.(*ast.Ident)
					if ok && ident.Name == "testsandbox" && (sel.Sel.Name == "Main" || sel.Sel.Name == "MainWith") {
						found = true
						return false
					}
					return true
				})
			}
		}
		if !found {
			missing = append(missing, filepath.ToSlash(rel))
		}
	}
	if len(missing) > 0 {
		t.Fatalf("packages with *_test.go missing TestMain -> testsandbox.Main:\n%s", strings.Join(missing, "\n"))
	}
}

var bareScriptSideEffectPatterns = []struct {
	name string
	re   *regexp.Regexp
}{
	{"fs_delete", regexp.MustCompile(`\b(rmSync|unlinkSync|rmdirSync)\b|\bfs(?:\.promises)?\.(rm|unlink|rmdir)\s*\(`)},
	{"fs_rename", regexp.MustCompile(`\brenameSync\b|\bfs(?:\.promises)?\.rename\s*\(`)},
	{"trash_or_registry", regexp.MustCompile(`\b(SHFileOperation\w*|IFileOperation|RegSetValue\w*|RegDelete\w*)\b|\btrash\b`)},
}

func TestStaticNoBareScriptSideEffects(t *testing.T) {
	root := repoRoot(t)
	guardRel := filepath.ToSlash(filepath.Join("scripts", "safefs.mjs"))
	sandboxRel := filepath.ToSlash(filepath.Join("scripts", "test-sandbox.mjs"))
	var violations []string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".git" || name == "node_modules" || name == "dist" || name == "bin" || name == "extdist" || name == "static" {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".mjs") && !strings.HasSuffix(name, ".js") {
			return nil
		}
		if strings.HasSuffix(name, ".test.mjs") || strings.HasSuffix(name, ".test.js") {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		if relSlash == guardRel || relSlash == sandboxRel {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		for idx, line := range strings.Split(string(b), "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, "*") {
				continue
			}
			for _, pat := range bareScriptSideEffectPatterns {
				if pat.re.MatchString(line) {
					violations = append(violations, fmt.Sprintf("%s:%d [%s]: %s", relSlash, idx+1, pat.name, trimmed))
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(violations)
	if len(violations) > 0 {
		t.Fatalf("found %d bare side-effect calls in .mjs/.js scripts:\n%s", len(violations), strings.Join(violations, "\n"))
	}
}

func TestStaticAllNodeTestsImportSandbox(t *testing.T) {
	root := repoRoot(t)
	var missing []string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".git" || name == "node_modules" || name == "dist" || name == "bin" || name == "extdist" || name == "static" {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".test.mjs") && !strings.HasSuffix(name, ".test.js") {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if !strings.Contains(string(b), "test-sandbox.mjs") {
			missing = append(missing, filepath.ToSlash(rel))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Fatalf("node test files missing test-sandbox.mjs import:\n%s", strings.Join(missing, "\n"))
	}
}

const sandboxBuildTag = "mistral_testsandbox"

func stringLitValue(expr ast.Expr) (string, bool) {
	lit, ok := expr.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return "", false
	}
	return strings.Trim(lit.Value, "`\""), true
}

func hasSandboxTagArgs(args []ast.Expr) bool {
	for i := 0; i < len(args); i++ {
		val, ok := stringLitValue(args[i])
		if !ok {
			continue
		}
		if val == "-tags" && i+1 < len(args) {
			next, ok := stringLitValue(args[i+1])
			if !ok {
				continue
			}
			for _, part := range strings.FieldsFunc(next, func(r rune) bool { return r == ',' || r == ' ' || r == '\t' }) {
				if part == sandboxBuildTag {
					return true
				}
			}
		}
		if strings.HasPrefix(val, "-tags=") {
			tagList := strings.TrimPrefix(val, "-tags=")
			for _, part := range strings.FieldsFunc(tagList, func(r rune) bool { return r == ',' || r == ' ' || r == '\t' }) {
				if part == sandboxBuildTag {
					return true
				}
			}
		}
	}
	return false
}

func TestStaticTestGoBuildUsesSandboxTag(t *testing.T) {
	root := repoRoot(t)
	fset := token.NewFileSet()
	var violations []string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".git" || name == "node_modules" || name == "web" || name == "extension" || name == "dist" || name == "bin" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		file, err := parser.ParseFile(fset, p, nil, 0)
		if err != nil {
			return err
		}
		ast.Inspect(file, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			ident, ok := sel.X.(*ast.Ident)
			if !ok || ident.Name != "exec" {
				return true
			}
			start := 0
			switch sel.Sel.Name {
			case "Command":
				start = 0
			case "CommandContext":
				start = 1
			default:
				return true
			}
			if len(call.Args) < start+2 {
				return true
			}
			cmdName, ok1 := stringLitValue(call.Args[start])
			subCmd, ok2 := stringLitValue(call.Args[start+1])
			if !ok1 || !ok2 || cmdName != "go" || subCmd != "build" {
				return true
			}
			if !hasSandboxTagArgs(call.Args[start+2:]) {
				pos := fset.Position(call.Pos())
				violations = append(violations, fmt.Sprintf("%s:%d: exec.%s(\"go\", \"build\", ...) missing -tags %s", filepath.ToSlash(rel), pos.Line, sel.Sel.Name, sandboxBuildTag))
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(violations)
	if len(violations) > 0 {
		t.Fatalf("found %d test go build calls missing -tags %s:\n%s", len(violations), sandboxBuildTag, strings.Join(violations, "\n"))
	}
}

func TestStaticProductionBuildsExcludeSandboxTag(t *testing.T) {
	root := repoRoot(t)
	var violations []string
	checkFile := func(relPath string) {
		full := filepath.Join(root, filepath.FromSlash(relPath))
		b, err := os.ReadFile(full)
		if err != nil {
			if os.IsNotExist(err) {
				return
			}
			t.Errorf("read %s: %v", relPath, err)
			return
		}
		for idx, line := range strings.Split(string(b), "\n") {
			if strings.Contains(line, sandboxBuildTag) {
				violations = append(violations, fmt.Sprintf("%s:%d: %s", relPath, idx+1, strings.TrimSpace(line)))
			}
		}
	}
	checkDir := func(relDir string, skipTests bool) {
		fullDir := filepath.Join(root, filepath.FromSlash(relDir))
		if _, err := os.Stat(fullDir); os.IsNotExist(err) {
			return
		}
		err := filepath.WalkDir(fullDir, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				return nil
			}
			if skipTests && strings.HasSuffix(d.Name(), "_test.go") {
				return nil
			}
			rel, err := filepath.Rel(root, p)
			if err != nil {
				return err
			}
			checkFile(filepath.ToSlash(rel))
			return nil
		})
		if err != nil {
			t.Errorf("walk %s: %v", relDir, err)
		}
	}
	checkDir(".github/workflows", false)
	checkDir("installer", false)
	checkFile("scripts/berth-plugin-pack.ps1")
	checkFile("scripts/berth-plugin-pack.sh")
	checkDir("cmd/release", true)
	checkDir("cmd/updater", true)
	checkDir("cmd/mistral", true)
	checkDir("cmd/berth-sidecar", true)
	checkDir("cmd/sign-assets", true)

	sort.Strings(violations)
	if len(violations) > 0 {
		t.Fatalf("production build paths must not reference %s:\n%s", sandboxBuildTag, strings.Join(violations, "\n"))
	}
}

func TestStaticSetLaunchAtLoginOnlyFromSettings(t *testing.T) {
	root := repoRoot(t)
	fset := token.NewFileSet()
	var violations []string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".git" || name == "node_modules" || name == "web" || name == "extension" || name == "dist" || name == "bin" {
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
		relSlash := filepath.ToSlash(rel)
		file, err := parser.ParseFile(fset, p, nil, 0)
		if err != nil {
			return err
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok {
				continue
			}
			if fn.Name.Name == "setLaunchAtLogin" {
				if !strings.HasPrefix(relSlash, "internal/app/autostart_") {
					pos := fset.Position(fn.Pos())
					violations = append(violations, fmt.Sprintf("%s:%d: declaration of setLaunchAtLogin outside internal/app/autostart_*.go", relSlash, pos.Line))
				}
				continue
			}
			isSettingsApply := relSlash == "internal/app/http_settings.go" && fn.Recv != nil && fn.Name.Name == "applySettings"
			isSettingsEntry := relSlash == "internal/app/http_settings.go" && fn.Recv != nil && (fn.Name.Name == "settings" || fn.Name.Name == "settingsReset")
			if fn.Body == nil {
				continue
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				switch fun := call.Fun.(type) {
				case *ast.Ident:
					if fun.Name == "setLaunchAtLogin" && !isSettingsApply {
						pos := fset.Position(call.Pos())
						violations = append(violations, fmt.Sprintf("%s:%d: call to setLaunchAtLogin inside %s (only allowed in internal/app/http_settings.go:applySettings)", relSlash, pos.Line, fn.Name.Name))
					}
				case *ast.SelectorExpr:
					if fun.Sel.Name == "applySettings" && !isSettingsEntry {
						pos := fset.Position(call.Pos())
						violations = append(violations, fmt.Sprintf("%s:%d: call to applySettings inside %s (only allowed in internal/app/http_settings.go:settings or settingsReset)", relSlash, pos.Line, fn.Name.Name))
					}
				}
				return true
			})
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(violations)
	if len(violations) > 0 {
		t.Fatalf("setLaunchAtLogin static gate violations:\n%s", strings.Join(violations, "\n"))
	}
}

var autostartWritePattern = regexp.MustCompile(`CurrentVersion\\+Run\b|SetWindowsRunValue|LaunchAgents`)

func TestStaticAutostartWritesOnlyInAutostartFiles(t *testing.T) {
	root := repoRoot(t)
	guardPrefix := filepath.Join("internal", "safefs") + string(filepath.Separator)
	sandboxPrefix := filepath.Join("internal", "testsandbox") + string(filepath.Separator)
	var violations []string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".git" || name == "node_modules" || name == "web" || name == "extension" || name == "dist" || name == "bin" {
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
		relSlash := filepath.ToSlash(rel)
		if strings.HasPrefix(rel, guardPrefix) || strings.HasPrefix(rel, sandboxPrefix) {
			return nil
		}
		if strings.HasPrefix(relSlash, "internal/app/autostart_") && strings.HasSuffix(relSlash, ".go") {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		for idx, line := range strings.Split(string(b), "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "//") {
				continue
			}
			if autostartWritePattern.MatchString(line) {
				violations = append(violations, fmt.Sprintf("%s:%d: %s", relSlash, idx+1, trimmed))
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(violations)
	if len(violations) > 0 {
		t.Fatalf("autostart Run/LaunchAgents writes must only live in internal/app/autostart_*.go:\n%s", strings.Join(violations, "\n"))
	}
}

func TestStaticNoDirectWriteFileToLaunchAgents(t *testing.T) {
	root := repoRoot(t)
	guardPrefix := filepath.Join("internal", "safefs") + string(filepath.Separator)
	sandboxPrefix := filepath.Join("internal", "testsandbox") + string(filepath.Separator)
	var violations []string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if name == ".git" || name == "node_modules" || name == "web" || name == "extension" || name == "dist" || name == "bin" {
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
		relSlash := filepath.ToSlash(rel)
		if strings.HasPrefix(rel, guardPrefix) || strings.HasPrefix(rel, sandboxPrefix) {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		src := string(b)
		isAutostart := strings.HasPrefix(relSlash, "internal/app/autostart_")
		if !isAutostart && !strings.Contains(src, "LaunchAgents") {
			return nil
		}
		for idx, line := range strings.Split(src, "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "//") {
				continue
			}
			if strings.Contains(line, "os.WriteFile") {
				violations = append(violations, fmt.Sprintf("%s:%d: direct os.WriteFile disallowed for autostart/LaunchAgents (use safefs.WriteFile)", relSlash, idx+1))
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(violations)
	if len(violations) > 0 {
		t.Fatalf("direct os.WriteFile to LaunchAgents violations:\n%s", strings.Join(violations, "\n"))
	}
}
