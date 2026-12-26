//go:build darwin

package app

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func resetTestKeychain(t *testing.T) {
	t.Helper()
	testKeychainMu.Lock()
	backup := make(map[string]string, len(testKeychain))
	for k, v := range testKeychain {
		backup[k] = v
	}
	testKeychain = map[string]string{}
	testKeychainMu.Unlock()
	t.Cleanup(func() {
		testKeychainMu.Lock()
		testKeychain = backup
		testKeychainMu.Unlock()
	})
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestReproDarwinKeychainPluginFallback(t *testing.T) {
	resetTestKeychain(t)

	const oldSvc = standaloneKeychainService
	tokenPlain := "tok-legacy-standalone-secret"
	cloudPlain := "sk-legacy-cloud-key"
	tokenAcct := sha256Hex(tokenPlain)
	cloudAcct := sha256Hex(cloudPlain)

	// Seed ONLY the standalone service entry; plugin mode must migrate it in background
	// to plaintext schema: 2 secrets.json and delete the old keychain entry afterwards.
	testKeychainMu.Lock()
	testKeychain[oldSvc+"\x00"+tokenAcct] = tokenPlain
	testKeychain[oldSvc+"\x00"+cloudAcct] = cloudPlain
	testKeychainMu.Unlock()

	dir := t.TempDir()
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
	sec := map[string]any{
		"schema": 1,
		"token":  "keychain:" + tokenAcct,
		"channel_keys": map[string]string{
			"ch_1": "keychain:" + cloudAcct,
		},
		"client_tokens": []any{},
	}
	raw, err := json.MarshalIndent(sec, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, secretsFileName), raw, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed to start background migration: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if a.credentialsPendingReason() == "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if a.token() != tokenPlain {
		a.Close()
		t.Fatalf("token = %q, want %q", a.token(), tokenPlain)
	}
	if len(a.config.Channels) != 1 || a.config.Channels[0].APIKey != cloudPlain {
		a.Close()
		t.Fatalf("channel key mismatch: channels=%+v, want %q", a.config.Channels, cloudPlain)
	}
	a.Close()

	// Verify old keychain entries were deleted after schema: 2 plaintext persisted.
	testKeychainMu.Lock()
	_, oldTokExists := testKeychain[oldSvc+"\x00"+tokenAcct]
	_, oldCloudExists := testKeychain[oldSvc+"\x00"+cloudAcct]
	testKeychainMu.Unlock()
	if oldTokExists || oldCloudExists {
		t.Fatalf("legacy keychain entries still present: tok=%v cloud=%v", oldTokExists, oldCloudExists)
	}

	// Reloading after migration succeeds purely from schema: 2 file.
	b, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin reload after migration failed: %v", err)
	}
	defer b.Close()
	if b.token() != tokenPlain {
		t.Fatalf("reloaded token = %q, want %q", b.token(), tokenPlain)
	}
}

func TestDarwinKeychainLockedPreservesSecretsWithoutWipe(t *testing.T) {
	resetTestKeychain(t)
	prevErr := testKeychainErr
	testKeychainErr = map[string]error{}
	t.Cleanup(func() {
		testKeychainMu.Lock()
		testKeychainErr = prevErr
		testKeychainMu.Unlock()
	})

	tokenPlain := "tok-locked-case"
	cloudPlain := "sk-locked-case"
	extPlain := "ext-locked-token"
	tokenAcct := sha256Hex(tokenPlain)
	cloudAcct := sha256Hex(cloudPlain)
	extAcct := sha256Hex(extPlain)

	// Simulate errSecInteractionNotAllowed on plugin keychain even though standalone has an entry.
	testKeychainMu.Lock()
	testKeychain[standaloneKeychainService+"\x00"+tokenAcct] = tokenPlain
	testKeychainErr[pluginKeychainService+"\x00"+tokenAcct] = errCredentialLocked
	testKeychainErr[pluginKeychainService+"\x00"+cloudAcct] = errCredentialLocked
	testKeychainErr[pluginKeychainService+"\x00"+extAcct] = errCredentialLocked
	testKeychainMu.Unlock()

	if _, _, _, err := resolveProtectedRef("keychain:"+tokenAcct, true, defaultCredentialHooks()); err != errCredentialLocked {
		t.Fatalf("expected errCredentialLocked without fallback, got %v", err)
	}

	dir := t.TempDir()
	sec := map[string]any{
		"schema": 1,
		"token":  "keychain:" + tokenAcct,
		"channel_keys": map[string]string{
			"ch_1": "keychain:" + cloudAcct,
		},
		"client_tokens": []legacyClientGrant{{
			ID:         "g1",
			ClientType: clientTypeBrowserExtension,
			ClientID:   "epficbaecbjclndbkkkdoliihpnbdejm",
			Token:      "keychain:" + extAcct,
		}},
	}
	raw, err := json.MarshalIndent(sec, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	secretsPath := filepath.Join(dir, secretsFileName)
	if err := os.WriteFile(secretsPath, raw, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed on locked keychain: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if got := a.credentialsPendingReason(); got != "" && got != credentialsPendingMigrating {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	gotPending := a.credentialsPendingReason()
	gotReauth := a.reauthRequired
	a.Close()

	after, err := os.ReadFile(secretsPath)
	if err != nil {
		t.Fatalf("read secrets.json: %v", err)
	}
	if !bytes.Equal(raw, after) {
		t.Fatalf("secrets.json modified on locked keychain:\norig=%s\nafter=%s", raw, after)
	}
	if gotPending != credentialsPendingLocked {
		t.Fatalf("credentials_pending = %q, want %q", gotPending, credentialsPendingLocked)
	}
	if gotReauth {
		t.Fatal("reauthRequired must stay false on transient keychain lock")
	}
}
