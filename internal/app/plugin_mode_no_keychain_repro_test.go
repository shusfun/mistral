package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/shusfun/mistral/internal/auth"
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

	// Also exercise saving a channel API key and client grant in plugin mode.
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_plain",
		Label:    "OpenAI Test",
		Kind:     "cloud",
		Protocol: "openai_chat",
		APIKey:   "sk-plugin-plain-test-key",
	}}
	if _, err := a.authStore.ImportLegacy([]auth.LegacyGrant{{
		ID:         "g-plain",
		ClientType: auth.ClientTypeBrowserExtension,
		ClientID:   "epficbaecbjclndbkkkdoliihpnbdejm",
		Token:      "ext-plugin-plain-token",
	}}); err != nil {
		t.Fatalf("ImportLegacy failed: %v", err)
	}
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
		{"channel_key", sec.ChannelKeys["ch_plain"]},
	} {
		if strings.HasPrefix(pair.val, "keychain:") || strings.HasPrefix(pair.val, "dpapi:") {
			t.Fatalf("plugin mode stored OS-protected ref for %s: %q", pair.name, pair.val)
		}
	}
	if sec.ChannelKeys["ch_plain"] != "sk-plugin-plain-test-key" {
		t.Fatalf("channel_keys[ch_plain] = %q, want plaintext key", sec.ChannelKeys["ch_plain"])
	}
	if strings.Contains(string(raw), `"client_tokens"`) || strings.Contains(string(raw), "ext-plugin-plain-token") {
		t.Fatalf("secrets.json must not persist client_tokens after auth.db migration: %s", raw)
	}
}
