package app

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReproTransientKeychainErrorDoesNotWipeSecrets(t *testing.T) {
	dir := isolateTestEnv(t)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}

	restore := setCredentialHooksForTest(credentialBackend{
		readKeychain: func(svc, account string) (string, error) {
			return "", errCredentialLocked
		},
		writeKeychain: func(svc, account, plain string) error {
			return errCredentialLocked
		},
		deleteKeychain: func(svc, account string) error {
			return errCredentialLocked
		},
		protectDPAPI: func(plain string) (string, error) {
			return "", errCredentialLocked
		},
		unprotectDPAPI: func(stored string) (string, error) {
			return "", errCredentialLocked
		},
	})
	defer restore()

	tokAcct := strings.Repeat("a", 64)
	cloudAcct := strings.Repeat("b", 64)
	extAcct := strings.Repeat("c", 64)
	orig := map[string]any{
		"schema":        1,
		"token":         "keychain:" + tokAcct,
		"cloud_api_key": "keychain:" + cloudAcct,
		"deepl_key":     "",
		"extension_tokens": []map[string]any{
			{
				"id":           "g-keep",
				"extension_id": "epficbaecbjclndbkkkdoliihpnbdejm",
				"token":        "keychain:" + extAcct,
				"label":        "Keep Me",
			},
		},
	}
	origBytes, err := json.MarshalIndent(orig, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	secretsPath := filepath.Join(dir, secretsFileName)
	if err := os.WriteFile(secretsPath, origBytes, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin should not fail on locked keychain: %v", err)
	}
	// Give the non-blocking background migration goroutine time to attempt and hit errCredentialLocked.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if got := a.credentialsPendingReason(); got != "" && got != "migrating" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	a.Close()

	afterBytes, err := os.ReadFile(secretsPath)
	if err != nil {
		t.Fatalf("read secrets.json after locked error: %v", err)
	}
	if !bytes.Equal(origBytes, afterBytes) {
		t.Fatalf("secrets.json bytes were modified on transient keychain lock error:\n--- orig ---\n%s\n--- after ---\n%s", origBytes, afterBytes)
	}
	if strings.Contains(string(afterBytes), `"cloud_api_key": ""`) {
		t.Fatalf("cloud_api_key was wiped: %s", afterBytes)
	}
}
