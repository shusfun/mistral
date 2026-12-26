package main

import (
	"archive/zip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	archiveutil "github.com/shusfun/mistral/internal/archive"
	"github.com/shusfun/mistral/internal/update"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestGeneratedReleaseIsAcceptedByUpdater(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"mistral-windows-x64-setup.exe", "mistral-macos-x64.dmg", "mistral-macos-arm64.dmg", "mistral-windows-x64.update.zip", "mistral-macos-x64.update.tar.zst", "mistral-macos-arm64.update.tar.zst"} {
		if e := os.WriteFile(filepath.Join(dir, name), []byte("fixture "+name), 0600); e != nil {
			t.Fatal(e)
		}
	}
	for _, name := range []string{"mistral-windows-x64.wails.update.zip", "mistral-macos-x64.update.tar.gz", "mistral-macos-arm64.update.tar.gz"} {
		if e := os.WriteFile(filepath.Join(dir, name), []byte("fixture "+name), 0600); e != nil {
			t.Fatal(e)
		}
	}
	notesFile := filepath.Join(dir, "releases.md")
	if e := os.WriteFile(notesFile, []byte("## 发布记录\n\n### v1.2.3（2026-12-25）\n\nRelease notes for v1.2.3.\n\n### v1.2.2（2026-12-20）\n\nOld notes.\n"), 0600); e != nil {
		t.Fatal(e)
	}
	pub, key, e := ed25519.GenerateKey(rand.Reader)
	if e != nil {
		t.Fatal(e)
	}
	t.Setenv("UPDATE_SIGNING_KEY", base64.StdEncoding.EncodeToString(key))
	t.Setenv("UPDATE_PUBLIC_KEY", base64.StdEncoding.EncodeToString(pub))
	if e = manifest(dir, "v1.2.3", "owner/manager", notesFile, "v0.2.0"); e != nil {
		t.Fatal(e)
	}
	s := httptest.NewTLSServer(http.FileServer(http.Dir(dir)))
	defer s.Close()
	m, e := update.FetchSigned(context.Background(), s.Client(), s.URL+"/release-manifest.json", base64.StdEncoding.EncodeToString(pub))
	if e != nil || m.ReleaseEpoch != update.ReleaseEpoch || len(m.Assets) != 6 {
		t.Fatalf("%+v %v", m, e)
	}
	if m.MinVersion != "v0.2.0" || m.Notes != "Release notes for v1.2.3." {
		t.Fatalf("unexpected manifest metadata: min=%q notes=%q", m.MinVersion, m.Notes)
	}
	for _, a := range m.Assets {
		if e = update.Verify(filepath.Join(dir, filepath.Base(a.URL)), a.SHA256); e != nil {
			t.Fatal(e)
		}
	}
	for _, name := range []string{"mistral-windows-x64.wails.update.zip", "mistral-macos-x64.update.tar.gz", "mistral-macos-arm64.update.tar.gz"} {
		data, _ := os.ReadFile(filepath.Join(dir, name))
		sum := sha256.Sum256(data)
		encoded, e := os.ReadFile(filepath.Join(dir, name+".sig"))
		if e != nil {
			t.Fatal(e)
		}
		sig, e := base64.StdEncoding.DecodeString(string(encoded))
		if e != nil || !ed25519.Verify(pub, sum[:], sig) {
			t.Fatal("invalid Wails signature", name, e)
		}
	}
	t.Setenv("UPDATE_PUBLIC_KEY", "wrong")
	if e = manifest(dir, "v1.2.3", "owner/manager", notesFile, "v0.2.0"); e == nil {
		t.Fatal("mismatched key accepted")
	}
}
func TestWindowsOnlyReleaseManifest(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"mistral-windows-x64-setup.exe", "mistral-windows-x64.update.zip", "mistral-windows-x64.wails.update.zip"} {
		if e := os.WriteFile(filepath.Join(dir, name), []byte("fixture "+name), 0600); e != nil {
			t.Fatal(e)
		}
	}
	notesFile := filepath.Join(dir, "releases.md")
	if e := os.WriteFile(notesFile, []byte("## 发布记录\n\n### v1.2.3（2026-12-25）\n\nWindows release notes.\n"), 0600); e != nil {
		t.Fatal(e)
	}
	pub, key, e := ed25519.GenerateKey(rand.Reader)
	if e != nil {
		t.Fatal(e)
	}
	t.Setenv("UPDATE_SIGNING_KEY", base64.StdEncoding.EncodeToString(key))
	t.Setenv("UPDATE_PUBLIC_KEY", base64.StdEncoding.EncodeToString(pub))
	if e = manifestFor(dir, "v1.2.3", "owner/manager", []string{"windows/amd64"}, notesFile, "v0.2.0"); e != nil {
		t.Fatal(e)
	}
	s := httptest.NewTLSServer(http.FileServer(http.Dir(dir)))
	defer s.Close()
	m, e := update.FetchSigned(context.Background(), s.Client(), s.URL+"/release-manifest.json", base64.StdEncoding.EncodeToString(pub))
	if e != nil || len(m.Assets) != 2 {
		t.Fatalf("%+v %v", m, e)
	}
	if m.MinVersion != "v0.2.0" || m.Notes != "Windows release notes." {
		t.Fatalf("unexpected manifest metadata: min=%q notes=%q", m.MinVersion, m.Notes)
	}
	for _, a := range m.Assets {
		if a.OS != "windows" || a.Arch != "amd64" {
			t.Fatalf("unexpected asset %+v", a)
		}
	}
	// 显式列出的平台缺文件必须报错，不能静默跳过。
	if e = manifestFor(dir, "v1.2.3", "owner/manager", []string{"windows/amd64", "darwin/arm64"}, notesFile, "v0.2.0"); e == nil {
		t.Fatal("missing darwin artifacts accepted")
	}
	if e = manifestFor(dir, "v1.2.3", "owner/manager", []string{"linux/amd64"}, notesFile, "v0.2.0"); e == nil {
		t.Fatal("unknown platform accepted")
	}
}
func TestWindowsUpdateArchiveLayout(t *testing.T) {
	dir := t.TempDir()
	wantFiles := []string{"mistral.exe", "mistral-updater.exe", "mistralctl.exe"}
	for _, name := range wantFiles {
		if e := os.WriteFile(filepath.Join(dir, name), []byte(name), 0700); e != nil {
			t.Fatal(e)
		}
	}
	if e := pack(dir, "windows", "amd64"); e != nil {
		t.Fatal(e)
	}
	updateZip := filepath.Join(dir, "mistral-windows-x64.update.zip")
	uz, e := zip.OpenReader(updateZip)
	if e != nil {
		t.Fatal(e)
	}
	gotNames := map[string]bool{}
	for _, f := range uz.File {
		gotNames[f.Name] = true
	}
	_ = uz.Close()
	if len(gotNames) != len(wantFiles) {
		t.Fatalf("update zip entries = %v, want %v", gotNames, wantFiles)
	}
	for _, name := range wantFiles {
		if !gotNames[name] {
			t.Fatalf("update zip missing %s (got %v)", name, gotNames)
		}
	}
	dest := t.TempDir()
	if e := archiveutil.Extract(updateZip, dest, 1000); e != nil {
		t.Fatal(e)
	}
	for _, name := range wantFiles {
		got, err := os.ReadFile(filepath.Join(dest, name))
		if err != nil {
			t.Fatalf("extracted %s missing: %v", name, err)
		}
		if string(got) != name {
			t.Fatalf("extracted %s = %q, want %q", name, got, name)
		}
	}
	z, e := zip.OpenReader(filepath.Join(dir, "mistral-windows-x64.wails.update.zip"))
	if e != nil {
		t.Fatal(e)
	}
	defer z.Close()
	if len(z.File) != 1 || z.File[0].Name != "mistral.exe" {
		t.Fatal("Wails archive must contain exactly the manager executable")
	}
}
