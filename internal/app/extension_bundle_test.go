package app

import (
	"os"
	"path/filepath"
	"testing"
)

func TestExtensionDirSyncAndExpose(t *testing.T) {
	dataDir := t.TempDir()
	extDir := filepath.Join(t.TempDir(), "extension")

	a, err := New("127.0.0.1:0", dataDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	defer a.Close()

	if got := a.ExtensionDirectory(); got != "" {
		t.Fatalf("ExtensionDirectory() before sync = %q, want empty", got)
	}

	a.SyncBundledExtension("")
	if got := a.ExtensionDirectory(); got != "" {
		t.Fatalf("ExtensionDirectory() after empty sync = %q, want empty", got)
	}

	a.SyncBundledExtension(extDir)
	if got := a.ExtensionDirectory(); got != extDir {
		t.Fatalf("ExtensionDirectory() after explicit sync = %q, want %q", got, extDir)
	}
	snap := a.extensionStatusSnapshot()
	if got, _ := snap["directory"].(string); got != extDir {
		t.Fatalf("extensionStatusSnapshot directory = %q, want %q", got, extDir)
	}
	if _, err := os.Stat(extDir); err == nil {
		manifest := filepath.Join(extDir, "manifest.json")
		info1, err1 := os.Stat(manifest)
		if err1 == nil {
			a.SyncBundledExtension(extDir)
			info2, err2 := os.Stat(manifest)
			if err2 != nil || !info1.ModTime().Equal(info2.ModTime()) {
				t.Fatalf("SyncBundledExtension rewrote unchanged manifest.json: %v -> %v (err=%v)", info1.ModTime(), info2.ModTime(), err2)
			}
		}
	}
}
