package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPluginBackgroundMigrationFromLegacyKeychainToSchema2(t *testing.T) {
	dir := isolateTestEnv(t)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}

	tokPlain := "tok-migrated-from-keychain-1111"
	cloudPlain := "sk-migrated-from-keychain-2222"
	extPlain := "ext-migrated-from-keychain-3333"
	tokAcct := strings.Repeat("1", 64)
	cloudAcct := strings.Repeat("2", 64)
	extAcct := strings.Repeat("3", 64)

	entries := map[string]string{
		pluginKeychainService + "\x00" + tokAcct:       tokPlain,
		standaloneKeychainService + "\x00" + cloudAcct: cloudPlain,
		pluginKeychainService + "\x00" + extAcct:       extPlain,
	}
	var mu sync.Mutex
	var events []string
	var deletedBeforeFilePlain atomic.Bool
	secretsPath := filepath.Join(dir, secretsFileName)

	restore := setCredentialHooksForTest(credentialBackend{
		readKeychain: func(svc, account string) (string, error) {
			time.Sleep(15 * time.Millisecond)
			mu.Lock()
			v, ok := entries[svc+"\x00"+account]
			mu.Unlock()
			if !ok {
				return "", errCredentialNotFound
			}
			return v, nil
		},
		writeKeychain: func(svc, account, plain string) error {
			t.Errorf("plugin mode must never writeKeychainItem (%s/%s)", svc, account)
			return nil
		},
		deleteKeychain: func(svc, account string) error {
			raw, err := os.ReadFile(secretsPath)
			if err != nil || !strings.Contains(string(raw), tokPlain) || strings.Contains(string(raw), "keychain:") {
				deletedBeforeFilePlain.Store(true)
			}
			mu.Lock()
			delete(entries, svc+"\x00"+account)
			events = append(events, svc+":"+account)
			mu.Unlock()
			return nil
		},
		protectDPAPI: func(plain string) (string, error) {
			t.Errorf("plugin mode must never call protectDPAPI")
			return "", errCredentialDecryptFailed
		},
		unprotectDPAPI: func(stored string) (string, error) {
			t.Errorf("plugin mode must never call unprotectDPAPI")
			return "", errCredentialDecryptFailed
		},
	})
	defer restore()

	seedState := map[string]any{
		"config": map[string]any{
			"theme": "system",
			"channels": []map[string]any{
				{"id": "ch_1", "label": "Cloud", "kind": "cloud", "protocol": "openai_chat"},
			},
		},
		"installed":  []any{},
		"operations": []any{},
	}
	sb, _ := json.Marshal(seedState)
	if err := os.WriteFile(filepath.Join(dir, "state.json"), sb, 0600); err != nil {
		t.Fatal(err)
	}
	legacy := map[string]any{
		"schema": 1,
		"token":  "keychain:" + tokAcct,
		"channel_keys": map[string]string{
			"ch_1": "keychain:" + cloudAcct,
		},
		"client_tokens": []map[string]any{
			{
				"id":          "g-mig",
				"client_type": "browser_extension",
				"client_id":   "epficbaecbjclndbkkkdoliihpnbdejm",
				"token":       "keychain:" + extAcct,
				"label":       "Migrated",
			},
		},
	}
	rawLegacy, err := json.MarshalIndent(legacy, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secretsPath, rawLegacy, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	defer a.Close()

	// /healthz must immediately respond 200 even while background migration runs.
	rr := httptest.NewRecorder()
	a.health(rr, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("/healthz status during migration = %d, want 200", rr.Code)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if a.credentialsPendingReason() == "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if got := a.credentialsPendingReason(); got != "" {
		t.Fatalf("migration did not finish, credentials_pending=%q", got)
	}
	if deletedBeforeFilePlain.Load() {
		t.Fatal("deleteKeychain was called before plaintext schema: 2 secrets.json was safely written")
	}
	if a.token() != tokPlain || len(a.config.Channels) != 1 || a.config.Channels[0].APIKey != cloudPlain {
		t.Fatalf("migrated values mismatch: tok=%q channels=%+v", a.token(), a.config.Channels)
	}
	if _, err := a.authStore.Authenticate(extPlain, ""); err != nil {
		t.Fatalf("migrated client token authenticate failed: %v", err)
	}

	afterRaw, err := os.ReadFile(secretsPath)
	if err != nil {
		t.Fatal(err)
	}
	var after persistedSecrets
	if err := json.Unmarshal(afterRaw, &after); err != nil {
		t.Fatal(err)
	}
	if after.Schema != secretsSchemaVersionPlugin {
		t.Fatalf("migrated schema = %d, want %d", after.Schema, secretsSchemaVersionPlugin)
	}
	if strings.Contains(string(afterRaw), "keychain:") {
		t.Fatalf("migrated secrets.json still contains keychain: ref: %s", afterRaw)
	}
	if strings.Contains(string(afterRaw), `"client_tokens"`) {
		t.Fatalf("migrated secrets.json must not retain client_tokens: %s", afterRaw)
	}

	mu.Lock()
	delCount := len(events)
	mu.Unlock()
	if delCount != 3 {
		t.Fatalf("expected 3 legacy keychain entries deleted, got %d (%v)", delCount, events)
	}
}

func TestCorruptSecretsArchivedBeforeReset(t *testing.T) {
	dir := isolateTestEnv(t)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	secretsPath := filepath.Join(dir, secretsFileName)
	corrupt := []byte("{not-valid-json")
	if err := os.WriteFile(secretsPath, corrupt, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed on corrupt secrets.json: %v", err)
	}
	defer a.Close()

	if !a.reauthRequired {
		t.Fatal("expected reauthRequired=true after corrupt secrets.json reset")
	}

	matches, err := filepath.Glob(filepath.Join(dir, "secrets.json.unreadable-*"))
	if err != nil || len(matches) != 1 {
		t.Fatalf("expected 1 archived unreadable secrets file, got matches=%v err=%v", matches, err)
	}
	archived, err := os.ReadFile(matches[0])
	if err != nil {
		t.Fatal(err)
	}
	if string(archived) != string(corrupt) {
		t.Fatalf("archived content = %q, want %q", archived, corrupt)
	}
}

func TestPluginBootstrapKeyReusedWhenValid(t *testing.T) {
	dir := isolateTestEnv(t)
	a1, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(dir, pluginBootstrapKeyFile)
	origBytes, err := os.ReadFile(keyPath)
	if err != nil {
		a1.Close()
		t.Fatal(err)
	}
	origKey := strings.TrimSpace(string(origBytes))
	past := time.Now().Add(-5 * time.Second).Truncate(time.Second)
	if err := os.Chtimes(keyPath, past, past); err != nil {
		a1.Close()
		t.Fatal(err)
	}
	// Simulate next wake leaving a valid plugin-manage.key in place (without calling Close removing it).
	a2 := &App{dataDir: dir, pluginMode: true}
	if err := a2.ensurePluginBootstrapKey(); err != nil {
		a1.Close()
		t.Fatalf("ensurePluginBootstrapKey reuse failed: %v", err)
	}
	if a2.pluginBootstrapKey != origKey {
		a1.Close()
		t.Fatalf("reused key = %q, want %q", a2.pluginBootstrapKey, origKey)
	}
	info, err := os.Stat(keyPath)
	if err != nil {
		a1.Close()
		t.Fatal(err)
	}
	if !info.ModTime().Equal(past) {
		a1.Close()
		t.Fatalf("valid plugin-manage.key was rewritten on wake: mtime %v -> %v", past, info.ModTime())
	}
	a1.Close()

	// Invalid key content must be replaced with a valid 64-hex key.
	if err := os.WriteFile(keyPath, []byte("short-invalid\n"), 0600); err != nil {
		t.Fatal(err)
	}
	a3 := &App{dataDir: dir, pluginMode: true}
	if err := a3.ensurePluginBootstrapKey(); err != nil {
		t.Fatalf("ensurePluginBootstrapKey replace invalid failed: %v", err)
	}
	if len(a3.pluginBootstrapKey) != 64 || a3.pluginBootstrapKey == "short-invalid" {
		t.Fatalf("expected replaced 64-hex key, got %q", a3.pluginBootstrapKey)
	}
}

func TestCredentialOpTimeoutReturnsErrCredentialTimeout(t *testing.T) {
	_, err := runCredentialOpWithTimeout(30*time.Millisecond, func() (string, error) {
		time.Sleep(200 * time.Millisecond)
		return "late", nil
	})
	if err != errCredentialTimeout {
		t.Fatalf("err = %v, want errCredentialTimeout", err)
	}
}
