//go:build darwin

package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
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

	const (
		oldSvc = "com.shusfun.mistral.credentials"
		newSvc = "com.shusfun.mistral.plugin.credentials"
	)
	tokenPlain := "tok-legacy-standalone-secret"
	cloudPlain := "sk-legacy-cloud-key"
	tokenAcct := sha256Hex(tokenPlain)
	cloudAcct := sha256Hex(cloudPlain)

	// Seed ONLY the standalone service entry; plugin service is missing.
	testKeychainMu.Lock()
	testKeychain[oldSvc+"\x00"+tokenAcct] = tokenPlain
	testKeychain[oldSvc+"\x00"+cloudAcct] = cloudPlain
	testKeychainMu.Unlock()

	dir := t.TempDir()
	state := map[string]any{
		"config": map[string]any{
			"token":         "keychain:" + tokenAcct,
			"cloud_api_key": "keychain:" + cloudAcct,
			"backend":       "cpu",
			"idle_minutes":  10,
		},
	}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "state.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed to fall back to standalone keychain: %v", err)
	}
	if a.token() != tokenPlain {
		a.Close()
		t.Fatalf("token = %q, want %q", a.token(), tokenPlain)
	}
	if a.config.CloudAPIKey != cloudPlain {
		a.Close()
		t.Fatalf("cloud key = %q, want %q", a.config.CloudAPIKey, cloudPlain)
	}
	a.Close()

	// Verify secrets were re-saved into the plugin service.
	testKeychainMu.Lock()
	gotNewTok, okTok := testKeychain[newSvc+"\x00"+tokenAcct]
	gotNewCloud, okCloud := testKeychain[newSvc+"\x00"+cloudAcct]
	delete(testKeychain, oldSvc+"\x00"+tokenAcct)
	delete(testKeychain, oldSvc+"\x00"+cloudAcct)
	testKeychainMu.Unlock()

	if !okTok || gotNewTok != tokenPlain {
		t.Fatalf("plugin keychain token missing or mismatch: ok=%v got=%q", okTok, gotNewTok)
	}
	if !okCloud || gotNewCloud != cloudPlain {
		t.Fatalf("plugin keychain cloud key missing or mismatch: ok=%v got=%q", okCloud, gotNewCloud)
	}

	// Reloading after deleting legacy entries must still succeed from plugin service.
	b, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin reload after migration failed: %v", err)
	}
	defer b.Close()
	if b.token() != tokenPlain {
		t.Fatalf("reloaded token = %q, want %q", b.token(), tokenPlain)
	}
}

func TestDarwinKeychainLockedVsNotFoundAndGracefulReset(t *testing.T) {
	resetTestKeychain(t)
	prevErr := testKeychainErr
	testKeychainErr = map[string]error{}
	t.Cleanup(func() {
		testKeychainMu.Lock()
		testKeychainErr = prevErr
		testKeychainMu.Unlock()
	})

	const (
		oldSvc = "com.shusfun.mistral.credentials"
		newSvc = "com.shusfun.mistral.plugin.credentials"
	)
	tokenPlain := "tok-locked-case"
	cloudPlain := "sk-missing-case"
	extPlain := "ext-missing-token"
	tokenAcct := sha256Hex(tokenPlain)
	cloudAcct := sha256Hex(cloudPlain)
	extAcct := sha256Hex(extPlain)

	// Simulate errSecInteractionNotAllowed on plugin keychain even though standalone has an entry.
	testKeychainMu.Lock()
	testKeychain[oldSvc+"\x00"+tokenAcct] = tokenPlain
	testKeychainErr[newSvc+"\x00"+tokenAcct] = errCredentialLocked
	testKeychainMu.Unlock()

	if _, _, err := unprotectSecretForMode("keychain:"+tokenAcct, true); err != errCredentialLocked {
		t.Fatalf("expected errCredentialLocked without fallback, got %v", err)
	}

	dir := t.TempDir()
	state := map[string]any{
		"config": map[string]any{
			"token":         "keychain:" + tokenAcct,
			"cloud_api_key": "keychain:" + cloudAcct,
			"extension_tokens": []ExtensionGrant{{
				ID:          "g1",
				ExtensionID: "epficbaecbjclndbkkkdoliihpnbdejm",
				Token:       "keychain:" + extAcct,
			}},
			"backend":      "cpu",
			"idle_minutes": 10,
		},
	}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "state.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}

	// Must NOT fail with state_corrupt: regenerates token, clears unreadable secrets, sets reauth_required.
	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed instead of resetting unreadable credentials: %v", err)
	}
	defer a.Close()

	if a.token() == "" || a.token() == tokenPlain {
		t.Fatalf("expected freshly regenerated token, got %q", a.token())
	}
	if a.config.CloudAPIKey != "" {
		t.Fatalf("expected unreadable CloudAPIKey cleared, got %q", a.config.CloudAPIKey)
	}
	if len(a.config.ExtensionTokens) != 0 {
		t.Fatalf("expected unreadable ExtensionTokens dropped, got %+v", a.config.ExtensionTokens)
	}
	if !a.reauthRequired {
		t.Fatal("expected reauthRequired=true after credential reset")
	}
}
