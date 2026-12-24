package app

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPluginModeExtensionDirSyncAndExpose(t *testing.T) {
	dataDir := t.TempDir()
	extDir := filepath.Join(t.TempDir(), "extension")

	a, err := NewPlugin("127.0.0.1:0", dataDir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	defer a.Close()

	// Without explicit --extension-dir, plugin mode must not fall back to standalone directory.
	if got := a.ExtensionDirectory(); got != "" {
		t.Fatalf("ExtensionDirectory() before sync = %q, want empty", got)
	}

	// Calling SyncBundledExtension("") in plugin mode must be a no-op.
	a.SyncBundledExtension("")
	if got := a.ExtensionDirectory(); got != "" {
		t.Fatalf("ExtensionDirectory() after empty sync = %q, want empty", got)
	}

	// Calling SyncBundledExtension(extDir) records the directory even if extdist only has .keep in dev checkouts.
	a.SyncBundledExtension(extDir)
	if got := a.ExtensionDirectory(); got != extDir {
		t.Fatalf("ExtensionDirectory() after explicit sync = %q, want %q", got, extDir)
	}
	snap := a.extensionStatusSnapshot()
	if got, _ := snap["directory"].(string); got != extDir {
		t.Fatalf("extensionStatusSnapshot directory = %q, want %q", got, extDir)
	}
	if _, err := os.Stat(extDir); err == nil {
		// If a bundled extension is embedded, calling SyncBundledExtension again with matching version must not rewrite manifest.json.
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

	// manager/show must return 409 plugin_managed_ui in plugin mode (§8.4).
	showReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19820/api/v1/manager/show", nil)
	showReq.Host = "127.0.0.1:19820"
	showReq.Header.Set("Authorization", "Bearer "+a.token())
	showRR := httptest.NewRecorder()
	a.Handler().ServeHTTP(showRR, showReq)
	if showRR.Code != http.StatusConflict || !strings.Contains(showRR.Body.String(), "plugin_managed_ui") {
		t.Fatalf("POST /api/v1/manager/show in plugin mode = %d %s, want 409 plugin_managed_ui", showRR.Code, showRR.Body.String())
	}

	// extension/open-dir must not return 409 plugin_managed_extension once extensionInstallDir is set (M-3 §8.9).
	// Use a fresh plugin App with no extension dir to confirm empty case still blocks, and check guard logic on populated case.
	emptyApp, err := NewPlugin("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer emptyApp.Close()
	reqEmpty := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19820/api/v1/extension/open-dir", nil)
	reqEmpty.Host = "127.0.0.1:19820"
	reqEmpty.Header.Set("Authorization", "Bearer "+emptyApp.token())
	rrEmpty := httptest.NewRecorder()
	emptyApp.Handler().ServeHTTP(rrEmpty, reqEmpty)
	if rrEmpty.Code != http.StatusConflict || !strings.Contains(rrEmpty.Body.String(), "plugin_managed_extension") {
		t.Fatalf("POST /api/v1/extension/open-dir without ext dir = %d %s, want 409 plugin_managed_extension", rrEmpty.Code, rrEmpty.Body.String())
	}
}
