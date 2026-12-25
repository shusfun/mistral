package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func isolateTestEnv(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	tmp := filepath.Join(home, "tmp")
	if err := os.MkdirAll(tmp, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
	t.Setenv("LOCALAPPDATA", filepath.Join(home, "AppData", "Local"))
	t.Setenv("USERPROFILE", home)
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, ".local", "share"))
	t.Setenv("TMP", tmp)
	t.Setenv("TEMP", tmp)
	t.Setenv("TMPDIR", tmp)
	return filepath.Join(home, "data")
}

func TestReproPluginModeNoKeychainOrDPAPI(t *testing.T) {
	dir := isolateTestEnv(t)

	var kcReads, kcWrites, kcDeletes, dpapiProtect, dpapiUnprotect atomic.Int64
	restore := setCredentialHooksForTest(credentialBackend{
		readKeychain: func(svc, account string) (string, error) {
			kcReads.Add(1)
			return "", errCredentialNotFound
		},
		writeKeychain: func(svc, account, plain string) error {
			kcWrites.Add(1)
			return nil
		},
		deleteKeychain: func(svc, account string) error {
			kcDeletes.Add(1)
			return nil
		},
		protectDPAPI: func(plain string) (string, error) {
			dpapiProtect.Add(1)
			return "dpapi:stub", nil
		},
		unprotectDPAPI: func(stored string) (string, error) {
			dpapiUnprotect.Add(1)
			return "", errCredentialDecryptFailed
		},
	})
	defer restore()

	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	defer a.Close()

	// Also exercise saving a cloud key, DeepL key, and extension grant in plugin mode.
	a.mu.Lock()
	a.config.CloudAPIKey = "sk-plugin-plain-test-key"
	a.config.DeepLKey = "deepl-plugin-plain-test:fx"
	a.config.ExtensionTokens = []ExtensionGrant{{
		ID:          "g-plain",
		ExtensionID: "epficbaecbjclndbkkkdoliihpnbdejm",
		Token:       "ext-plugin-plain-token",
	}}
	a.mu.Unlock()
	if err := a.save(); err != nil {
		t.Fatalf("save in plugin mode failed: %v", err)
	}

	if kcReads.Load() != 0 || kcWrites.Load() != 0 || kcDeletes.Load() != 0 {
		t.Fatalf("plugin mode touched keychain: reads=%d writes=%d deletes=%d", kcReads.Load(), kcWrites.Load(), kcDeletes.Load())
	}
	if dpapiProtect.Load() != 0 || dpapiUnprotect.Load() != 0 {
		t.Fatalf("plugin mode touched DPAPI: protect=%d unprotect=%d", dpapiProtect.Load(), dpapiUnprotect.Load())
	}

	raw, err := os.ReadFile(filepath.Join(dir, secretsFileName))
	if err != nil {
		t.Fatalf("read secrets.json: %v", err)
	}
	var sec persistedSecrets
	if err := json.Unmarshal(raw, &sec); err != nil {
		t.Fatalf("unmarshal secrets.json: %v", err)
	}
	if sec.Schema != 2 {
		t.Fatalf("plugin mode secrets.json schema = %d, want 2", sec.Schema)
	}
	for _, pair := range []struct {
		name string
		val  string
	}{
		{"token", sec.Token},
		{"cloud_api_key", sec.CloudAPIKey},
		{"deepl_key", sec.DeepLKey},
	} {
		if strings.HasPrefix(pair.val, "keychain:") || strings.HasPrefix(pair.val, "dpapi:") {
			t.Fatalf("plugin mode stored OS-protected ref for %s: %q", pair.name, pair.val)
		}
	}
	if sec.CloudAPIKey != "sk-plugin-plain-test-key" {
		t.Fatalf("cloud_api_key = %q, want plaintext key", sec.CloudAPIKey)
	}
	if len(sec.ExtensionTokens) != 1 || sec.ExtensionTokens[0].Token != "ext-plugin-plain-token" {
		t.Fatalf("extension_tokens = %+v, want plaintext token", sec.ExtensionTokens)
	}
}
