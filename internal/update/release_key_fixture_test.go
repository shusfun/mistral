package update

import (
	"crypto/ed25519"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	berthRootPubKeyFixture = "9krUqPngIbbmnxwTCg3UC9pp2AkuzelVbLbc8PCIU1o="
	releaseKeyRelPath      = "berth/update-public-key.txt"
)

func TestReleaseUpdatePublicKeyVerifiesV0212Fixture(t *testing.T) {
	keyPath := filepath.Join("..", "..", filepath.FromSlash(releaseKeyRelPath))
	rawKey, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("read single source key file %s: %v", keyPath, err)
	}
	trimmed := strings.TrimSpace(string(rawKey))
	if trimmed == "" {
		t.Fatalf("single source key file %s is empty", keyPath)
	}
	if strings.ContainsAny(trimmed, "\r\n") {
		t.Fatalf("single source key file %s must contain exactly one line, got %q", keyPath, trimmed)
	}

	pubBytes, err := base64.StdEncoding.DecodeString(trimmed)
	if err != nil || len(pubBytes) != ed25519.PublicKeySize {
		t.Fatalf("invalid Ed25519 public key in %s: len=%d err=%v", keyPath, len(pubBytes), err)
	}

	sumsData, err := os.ReadFile(filepath.Join("testdata", "v0.2.12", "SHA256SUMS"))
	if err != nil {
		t.Fatalf("read fixture SHA256SUMS: %v", err)
	}
	sigRaw, err := os.ReadFile(filepath.Join("testdata", "v0.2.12", "SHA256SUMS.sig"))
	if err != nil {
		t.Fatalf("read fixture SHA256SUMS.sig: %v", err)
	}
	sigBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sigRaw)))
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		t.Fatalf("invalid fixture signature: len=%d err=%v", len(sigBytes), err)
	}

	if !ed25519.Verify(ed25519.PublicKey(pubBytes), sumsData, sigBytes) {
		t.Fatalf("configured release public key %s failed to verify v0.2.12 SHA256SUMS.sig", trimmed)
	}

	// Negative check: Berth's official plugin root key must never verify mistral release artifacts.
	berthPubBytes, err := base64.StdEncoding.DecodeString(berthRootPubKeyFixture)
	if err != nil || len(berthPubBytes) != ed25519.PublicKeySize {
		t.Fatalf("invalid berth root pubkey fixture: len=%d err=%v", len(berthPubBytes), err)
	}
	if ed25519.Verify(ed25519.PublicKey(berthPubBytes), sumsData, sigBytes) {
		t.Fatalf("unexpectedly verified mistral v0.2.12 release signature with Berth root key")
	}
}

func TestPackScriptsUseSingleSourceUpdatePublicKeyFile(t *testing.T) {
	scripts := []struct {
		relPath string
		refPath string
	}{
		{relPath: "scripts/berth-plugin-pack.ps1", refPath: `berth\update-public-key.txt`},
		{relPath: "scripts/berth-plugin-pack.sh", refPath: `berth/update-public-key.txt`},
	}
	for _, tc := range scripts {
		fullPath := filepath.Join("..", "..", filepath.FromSlash(tc.relPath))
		contentBytes, err := os.ReadFile(fullPath)
		if err != nil {
			t.Fatalf("read %s: %v", fullPath, err)
		}
		content := string(contentBytes)
		if !strings.Contains(content, tc.refPath) && !strings.Contains(content, releaseKeyRelPath) {
			t.Fatalf("%s must read UPDATE_PUBLIC_KEY from %s", tc.relPath, releaseKeyRelPath)
		}
		if strings.Contains(content, "9krUqPng") {
			t.Fatalf("%s must not reference Berth root public key 9krUqPng", tc.relPath)
		}
	}
}
