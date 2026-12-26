package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/shusfun/mistral/internal/safefs"
	"github.com/shusfun/mistral/internal/update"
)

type gitFixture struct {
	t      *testing.T
	remote string
	work   string
}

func isolateGitEnv(t *testing.T) {
	t.Helper()
	emptyCfg := filepath.Join(t.TempDir(), "empty.gitconfig")
	if err := os.WriteFile(emptyCfg, nil, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", emptyCfg)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
}

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := defaultGitRunner(dir, args...)
	if err != nil {
		t.Fatalf("git %v in %s failed: %v", args, dir, err)
	}
	return out
}

func writeFixtureFile(t *testing.T, root, rel, content string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0644); err != nil {
		t.Fatal(err)
	}
}

func newGitFixture(t *testing.T, version string) *gitFixture {
	t.Helper()
	isolateGitEnv(t)
	base := t.TempDir()
	remote := filepath.Join(base, "remote.git")
	work := filepath.Join(base, "work")
	if err := os.MkdirAll(remote, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(work, 0755); err != nil {
		t.Fatal(err)
	}
	mustGit(t, remote, "init", "--bare", "-b", "main")
	mustGit(t, work, "init", "-b", "main")
	mustGit(t, work, "config", "user.name", "Test Bot")
	mustGit(t, work, "config", "user.email", "test@example.com")
	mustGit(t, work, "remote", "add", "origin", remote)

	bare := strings.TrimPrefix(version, "v")
	writeFixtureFile(t, work, appVersionRelPath, "package app\n\nvar Version = \""+version+"\"\n")
	writeFixtureFile(t, work, webPkgRelPath, "{\n  \"name\": \"mistral-web\",\n  \"version\": \""+bare+"\",\n  \"private\": true\n}\n")
	writeFixtureFile(t, work, extPkgRelPath, "{\n  \"name\": \"qingyi-extension\",\n  \"version\": \""+bare+"\",\n  \"private\": true\n}\n")
	writeFixtureFile(t, work, defaultNotesFile, "## 发布记录\n\n### "+version+"（2026-12-26）\n\n- 修复门禁测试场景。\n\n### v0.2.12（2026-12-25）\n\n- 历史版本说明。\n")
	writeFixtureFile(t, work, workflowRelPath, "name: manager-release\nenv:\n  RELEASE_PLATFORMS: windows/amd64\n")

	mustGit(t, work, "add", "-A")
	mustGit(t, work, "commit", "-m", "release fixture "+version)
	mustGit(t, work, "push", "-u", "origin", "main")
	return &gitFixture{t: t, remote: remote, work: work}
}

func assertGateStates(t *testing.T, results []gateResult, wantFail map[int]bool) {
	t.Helper()
	if len(results) != 9 {
		t.Fatalf("expected 9 gate results, got %d: %+v", len(results), results)
	}
	for i, r := range results {
		gateNo := i + 1
		expectFail := wantFail[gateNo]
		if expectFail && r.Passed {
			t.Errorf("gate %d (%s): expected FAIL, got PASS (%s)", gateNo, r.Name, r.Reason)
		}
		if !expectFail && !r.Passed {
			t.Errorf("gate %d (%s): expected PASS, got FAIL (%s)", gateNo, r.Name, r.Reason)
		}
	}
}

func defaultVerifyOpts(work, version string) verifyOptions {
	return verifyOptions{
		workDir:    work,
		version:    version,
		remote:     "origin",
		platforms:  []string{"windows/amd64"},
		minVersion: "v0.2.0",
		git:        defaultGitRunner,
	}
}

func TestVerifyAllPass(t *testing.T) {
	f := newGitFixture(t, "v0.2.13")
	mustGit(t, f.work, "tag", "-a", "v0.2.13", "-m", "v0.2.13")
	mustGit(t, f.work, "push", "origin", "v0.2.13")

	results := verifyRelease(defaultVerifyOpts(f.work, "v0.2.13"))
	assertGateStates(t, results, nil)
}

func TestVerifyFeatureBranchTagFailsGate4(t *testing.T) {
	f := newGitFixture(t, "v0.2.12")
	mustGit(t, f.work, "checkout", "-b", "feat/unmerged")
	writeFixtureFile(t, f.work, appVersionRelPath, "package app\n\nvar Version = \"v0.2.13\"\n")
	writeFixtureFile(t, f.work, webPkgRelPath, "{\n  \"name\": \"mistral-web\",\n  \"version\": \"0.2.13\",\n  \"private\": true\n}\n")
	writeFixtureFile(t, f.work, extPkgRelPath, "{\n  \"name\": \"qingyi-extension\",\n  \"version\": \"0.2.13\",\n  \"private\": true\n}\n")
	writeFixtureFile(t, f.work, defaultNotesFile, "## 发布记录\n\n### v0.2.13（2026-12-26）\n\n- 分支未合入。\n")
	mustGit(t, f.work, "add", "-A")
	mustGit(t, f.work, "commit", "-m", "feature commit")
	mustGit(t, f.work, "tag", "-a", "v0.2.13", "-m", "v0.2.13")
	mustGit(t, f.work, "push", "origin", "v0.2.13")

	results := verifyRelease(defaultVerifyOpts(f.work, "v0.2.13"))
	assertGateStates(t, results, map[int]bool{4: true})
}

func TestVerifyLightweightTagFailsGate2(t *testing.T) {
	f := newGitFixture(t, "v0.2.13")
	mustGit(t, f.work, "tag", "v0.2.13")
	mustGit(t, f.work, "push", "origin", "v0.2.13")

	results := verifyRelease(defaultVerifyOpts(f.work, "v0.2.13"))
	assertGateStates(t, results, map[int]bool{2: true})
}

func TestVerifyWebPackageMismatchFailsGate6(t *testing.T) {
	f := newGitFixture(t, "v0.2.13")
	writeFixtureFile(t, f.work, webPkgRelPath, "{\n  \"name\": \"mistral-web\",\n  \"version\": \"0.2.12\",\n  \"private\": true\n}\n")
	mustGit(t, f.work, "add", webPkgRelPath)
	mustGit(t, f.work, "commit", "-m", "mismatch web version")
	mustGit(t, f.work, "push", "origin", "main")
	mustGit(t, f.work, "tag", "-a", "v0.2.13", "-m", "v0.2.13")
	mustGit(t, f.work, "push", "origin", "v0.2.13")

	results := verifyRelease(defaultVerifyOpts(f.work, "v0.2.13"))
	assertGateStates(t, results, map[int]bool{6: true})
	if !strings.Contains(results[5].Reason, webPkgRelPath) {
		t.Fatalf("expected gate 6 reason to mention %s, got %q", webPkgRelPath, results[5].Reason)
	}
}

func TestVerifyVersionOrderingAndMinorBumpGate7(t *testing.T) {
	// v0.2.12 compared against existing max tag v0.2.13 -> gate 7 FAIL.
	f1 := newGitFixture(t, "v0.2.12")
	mustGit(t, f1.work, "tag", "-a", "v0.2.12", "-m", "v0.2.12")
	mustGit(t, f1.work, "push", "origin", "v0.2.12")
	writeFixtureFile(t, f1.work, appVersionRelPath, "package app\n\nvar Version = \"v0.2.13\"\n")
	mustGit(t, f1.work, "add", appVersionRelPath)
	mustGit(t, f1.work, "commit", "-m", "later commit")
	mustGit(t, f1.work, "push", "origin", "main")
	mustGit(t, f1.work, "tag", "-a", "v0.2.13", "-m", "v0.2.13")
	mustGit(t, f1.work, "push", "origin", "v0.2.13")

	results := verifyRelease(defaultVerifyOpts(f1.work, "v0.2.12"))
	assertGateStates(t, results, map[int]bool{7: true})

	// v0.3.0 with existing v0.2.13: fails without -allow-minor-bump, passes with it.
	f2 := newGitFixture(t, "v0.2.13")
	mustGit(t, f2.work, "tag", "-a", "v0.2.13", "-m", "v0.2.13")
	mustGit(t, f2.work, "push", "origin", "v0.2.13")
	writeFixtureFile(t, f2.work, appVersionRelPath, "package app\n\nvar Version = \"v0.3.0\"\n")
	writeFixtureFile(t, f2.work, webPkgRelPath, "{\n  \"name\": \"mistral-web\",\n  \"version\": \"0.3.0\",\n  \"private\": true\n}\n")
	writeFixtureFile(t, f2.work, extPkgRelPath, "{\n  \"name\": \"qingyi-extension\",\n  \"version\": \"0.3.0\",\n  \"private\": true\n}\n")
	writeFixtureFile(t, f2.work, defaultNotesFile, "## 发布记录\n\n### v0.3.0（2026-12-26）\n\n- 次版本升级。\n")
	mustGit(t, f2.work, "add", "-A")
	mustGit(t, f2.work, "commit", "-m", "minor bump v0.3.0")
	mustGit(t, f2.work, "push", "origin", "main")
	mustGit(t, f2.work, "tag", "-a", "v0.3.0", "-m", "v0.3.0")
	mustGit(t, f2.work, "push", "origin", "v0.3.0")

	opts := defaultVerifyOpts(f2.work, "v0.3.0")
	assertGateStates(t, verifyRelease(opts), map[int]bool{7: true})
	opts.allowMinorBump = true
	assertGateStates(t, verifyRelease(opts), nil)
}

func TestVerifyMissingRemoteTagAndDirtyWorktree(t *testing.T) {
	f := newGitFixture(t, "v0.2.13")
	mustGit(t, f.work, "tag", "-a", "v0.2.13", "-m", "v0.2.13")
	assertGateStates(t, verifyRelease(defaultVerifyOpts(f.work, "v0.2.13")), map[int]bool{5: true})

	mustGit(t, f.work, "push", "origin", "v0.2.13")
	writeFixtureFile(t, f.work, "dirty.txt", "uncommitted\n")
	assertGateStates(t, verifyRelease(defaultVerifyOpts(f.work, "v0.2.13")), map[int]bool{3: true})
}

func TestVerifyNotesAndPlatformGates(t *testing.T) {
	// Empty notes section -> gate 8 FAIL.
	f := newGitFixture(t, "v0.2.13")
	writeFixtureFile(t, f.work, defaultNotesFile, "## 发布记录\n\n### v0.2.13（2026-12-26）\n\n### v0.2.12（2026-12-25）\n\n- 旧记录。\n")
	mustGit(t, f.work, "add", defaultNotesFile)
	mustGit(t, f.work, "commit", "-m", "empty notes")
	mustGit(t, f.work, "push", "origin", "main")
	mustGit(t, f.work, "tag", "-a", "v0.2.13", "-m", "v0.2.13")
	mustGit(t, f.work, "push", "origin", "v0.2.13")
	assertGateStates(t, verifyRelease(defaultVerifyOpts(f.work, "v0.2.13")), map[int]bool{8: true})

	// min_version > version -> gate 8 FAIL.
	f2 := newGitFixture(t, "v0.2.13")
	mustGit(t, f2.work, "tag", "-a", "v0.2.13", "-m", "v0.2.13")
	mustGit(t, f2.work, "push", "origin", "v0.2.13")
	opts := defaultVerifyOpts(f2.work, "v0.2.13")
	opts.minVersion = "v0.2.14"
	assertGateStates(t, verifyRelease(opts), map[int]bool{8: true})

	// Unknown or mismatched platform -> gate 9 FAIL.
	opts = defaultVerifyOpts(f2.work, "v0.2.13")
	opts.platforms = []string{"linux/amd64"}
	assertGateStates(t, verifyRelease(opts), map[int]bool{9: true})
	opts.platforms = []string{"windows/amd64", "darwin/arm64"}
	assertGateStates(t, verifyRelease(opts), map[int]bool{9: true})
}

func TestPrepareFailuresAndBytePreservingSuccess(t *testing.T) {
	f := newGitFixture(t, "v0.2.12")
	// Add custom spacing, CRLF, and package-lock.json with a nested dependency version that must stay untouched.
	appOrig := "package app\r\n\r\nvar Version = \"v0.2.12\"\r\nvar Keep = \"v0.2.12\"\r\n"
	webOrig := "{\r\n  \"name\": \"mistral-web\",\r\n  \"version\":   \"0.2.12\",\r\n  \"nested\": { \"version\": \"0.2.12\" }\r\n}\r\n"
	extOrig := "{\n    \"name\": \"qingyi-extension\",\n    \"version\": \"0.2.12\",\n    \"private\": true\n}\n"
	lockOrig := "{\n  \"name\": \"mistral-web\",\n  \"version\": \"0.2.12\",\n  \"lockfileVersion\": 3,\n  \"packages\": {\n    \"\": {\n      \"name\": \"mistral-web\",\n      \"version\": \"0.2.12\"\n    },\n    \"node_modules/dep\": {\n      \"version\": \"0.2.12\"\n    }\n  }\n}\n"
	writeFixtureFile(t, f.work, appVersionRelPath, appOrig)
	writeFixtureFile(t, f.work, webPkgRelPath, webOrig)
	writeFixtureFile(t, f.work, extPkgRelPath, extOrig)
	writeFixtureFile(t, f.work, webLockRelPath, lockOrig)
	mustGit(t, f.work, "add", "-A")
	mustGit(t, f.work, "commit", "-m", "formatting fixture")

	var out bytes.Buffer
	// Missing release notes -> fail without modifying files.
	if err := prepareRelease(f.work, "v0.2.13", false, defaultGitRunner, &out); err == nil {
		t.Fatal("expected prepare to fail without release notes section")
	}

	// Non-main branch -> fail.
	writeFixtureFile(t, f.work, defaultNotesFile, "## 发布记录\n\n### v0.2.13（2026-12-26）\n\n- 新增发布门禁。\n")
	mustGit(t, f.work, "add", defaultNotesFile)
	mustGit(t, f.work, "commit", "-m", "add notes")
	mustGit(t, f.work, "checkout", "-b", "topic")
	if err := prepareRelease(f.work, "v0.2.13", false, defaultGitRunner, &out); err == nil {
		t.Fatal("expected prepare to fail off main branch")
	}
	mustGit(t, f.work, "checkout", "main")

	// Dirty worktree -> fail.
	writeFixtureFile(t, f.work, "tmp.txt", "dirty")
	if err := prepareRelease(f.work, "v0.2.13", false, defaultGitRunner, &out); err == nil {
		t.Fatal("expected prepare to fail on dirty worktree")
	}
	_ = safefs.Remove(filepath.Join(f.work, "tmp.txt"))

	// Minor bump without flag -> fail.
	if err := prepareRelease(f.work, "v0.3.0", false, defaultGitRunner, &out); err == nil {
		t.Fatal("expected prepare to reject minor bump without -allow-minor-bump")
	}

	// Success -> exact byte-preserving replacement.
	out.Reset()
	if err := prepareRelease(f.work, "v0.2.13", false, defaultGitRunner, &out); err != nil {
		t.Fatalf("prepare failed: %v", err)
	}
	assertFileEq := func(rel, want string) {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(f.work, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatal(err)
		}
		if string(b) != want {
			t.Fatalf("%s mismatch:\n--- got ---\n%q\n--- want ---\n%q", rel, string(b), want)
		}
	}
	assertFileEq(appVersionRelPath, "package app\r\n\r\nvar Version = \"v0.2.13\"\r\nvar Keep = \"v0.2.12\"\r\n")
	assertFileEq(webPkgRelPath, "{\r\n  \"name\": \"mistral-web\",\r\n  \"version\":   \"0.2.13\",\r\n  \"nested\": { \"version\": \"0.2.12\" }\r\n}\r\n")
	assertFileEq(extPkgRelPath, "{\n    \"name\": \"qingyi-extension\",\n    \"version\": \"0.2.13\",\n    \"private\": true\n}\n")
	assertFileEq(webLockRelPath, "{\n  \"name\": \"mistral-web\",\n  \"version\": \"0.2.13\",\n  \"lockfileVersion\": 3,\n  \"packages\": {\n    \"\": {\n      \"name\": \"mistral-web\",\n      \"version\": \"0.2.13\"\n    },\n    \"node_modules/dep\": {\n      \"version\": \"0.2.12\"\n    }\n  }\n}\n")
}

func TestManifestContainsMinVersionAndNotes(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"mistral-windows-x64-setup.exe", "mistral-windows-x64.update.zip", "mistral-windows-x64.wails.update.zip"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("data-"+name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	notesPath := filepath.Join(dir, "releases.md")
	notesDoc := "## 发布记录\n\n### v0.2.13（2026-12-26）\n\n- 支持发布门禁。\n- 填充更新说明。\n\n### v0.2.12（2026-12-25）\n\n- 旧说明。\n"
	if err := os.WriteFile(notesPath, []byte(notesDoc), 0600); err != nil {
		t.Fatal(err)
	}
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("UPDATE_SIGNING_KEY", base64.StdEncoding.EncodeToString(key))
	t.Setenv("UPDATE_PUBLIC_KEY", base64.StdEncoding.EncodeToString(pub))

	if err := manifestFor(dir, "v0.2.13", "shusfun/mistral", []string{"windows/amd64"}, notesPath, defaultMinVersion); err != nil {
		t.Fatalf("manifestFor failed: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "release-manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m update.Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if m.MinVersion != "v0.2.0" {
		t.Fatalf("expected min_version v0.2.0, got %q", m.MinVersion)
	}
	wantNotes := "- 支持发布门禁。\n- 填充更新说明。"
	if m.Notes != wantNotes {
		t.Fatalf("notes mismatch: got %q want %q", m.Notes, wantNotes)
	}
	// Negative cases: min_version > version and missing notes section.
	if err := manifestFor(dir, "v0.2.13", "shusfun/mistral", []string{"windows/amd64"}, notesPath, "v0.2.14"); err == nil {
		t.Fatal("expected min_version > version to fail")
	}
	if err := manifestFor(dir, "v0.2.14", "shusfun/mistral", []string{"windows/amd64"}, notesPath, defaultMinVersion); err == nil {
		t.Fatal("expected missing notes section to fail")
	}
}

func TestParseSubcommandArgsOrder(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"v0.2.13", "-platforms", "windows/amd64"}, "v0.2.13"},
		{[]string{"-platforms", "windows/amd64", "v0.2.13"}, "v0.2.13"},
	} {
		fs := flag.NewFlagSet("verify", flag.ContinueOnError)
		p := fs.String("platforms", "", "")
		ver, err := parseSubcommandArgs(fs, tc.args)
		if err != nil || ver != tc.want || *p != "windows/amd64" {
			t.Fatalf("args=%v got ver=%q platforms=%q err=%v", tc.args, ver, *p, err)
		}
	}
}
