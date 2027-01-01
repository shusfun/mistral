package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSecretsSchema2PersistenceAndBackupRecovery(t *testing.T) {
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	origToken := a.token()
	a.mu.Lock()
	a.config.Channels = []Channel{{ID: "ch_test1", Label: "OpenAI", Kind: "llm", Protocol: "openai_chat", BaseURL: "https://api.example.com", APIKey: "sk-secret-key-999", Model: "gpt-4o", Enabled: true}}
	a.mu.Unlock()
	if err := a.save(); err != nil {
		a.Close()
		t.Fatalf("save failed: %v", err)
	}
	a.Close()

	// state.json must never contain secrets.
	stateRaw, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(stateRaw), origToken) || strings.Contains(string(stateRaw), "sk-secret-key-999") {
		t.Fatalf("state.json leaked secrets: %s", stateRaw)
	}

	// secrets.json must be schema 2 and hold token + channel_keys.
	secPath := filepath.Join(dir, secretsFileName)
	secRaw, err := os.ReadFile(secPath)
	if err != nil {
		t.Fatal(err)
	}
	var sec persistedSecrets
	if err := json.Unmarshal(secRaw, &sec); err != nil {
		t.Fatal(err)
	}
	if sec.Schema != secretsSchemaVersion || sec.Token != origToken || sec.ChannelKeys["ch_test1"] != "sk-secret-key-999" {
		t.Fatalf("unexpected secrets.json: %+v", sec)
	}

	// Reload preserves token and channel key.
	b, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("reload failed: %v", err)
	}
	if b.token() != origToken || len(b.config.Channels) != 1 || b.config.Channels[0].APIKey != "sk-secret-key-999" {
		b.Close()
		t.Fatalf("reload lost secrets: token=%q channels=%+v", b.token(), b.config.Channels)
	}
	b.Close()

	// Corrupt secrets.json -> recovers from secrets.json.bak.
	if err := os.WriteFile(secPath+".bak", secRaw, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secPath, []byte("{corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	c, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("recovery from .bak failed: %v", err)
	}
	if c.token() != origToken || c.config.Channels[0].APIKey != "sk-secret-key-999" {
		c.Close()
		t.Fatalf("recovered secrets mismatch")
	}
	c.Close()

	// Corrupt both primary and .bak -> archives unreadable file, regenerates token, marks reauth_required.
	if err := os.WriteFile(secPath, []byte("{corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secPath+".bak", []byte("{corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	d, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("reset on double-corrupt secrets failed: %v", err)
	}
	defer d.Close()
	if !d.reauthRequired || d.token() == "" || d.token() == origToken {
		t.Fatalf("expected reauthRequired with fresh token, got reauth=%v token=%q", d.reauthRequired, d.token())
	}
	archived, _ := filepath.Glob(filepath.Join(dir, "secrets.json.unreadable-*"))
	if len(archived) == 0 {
		t.Fatal("expected unreadable secrets.json to be archived")
	}
}
