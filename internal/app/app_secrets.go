package app

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/safefs"
)

const (
	secretsFileName      = "secrets.json"
	secretsSchemaVersion = 2
)

type persistedSecrets struct {
	Schema      int               `json:"schema"`
	Token       string            `json:"token"`
	ChannelKeys map[string]string `json:"channel_keys,omitempty"`
}

func loadSecretsFile(path string) (persistedSecrets, error) {
	var parsed persistedSecrets
	b, err := os.ReadFile(path)
	if err != nil {
		return parsed, err
	}
	if len(bytes.TrimSpace(b)) == 0 {
		return parsed, errors.New("secrets_file_empty")
	}
	if err := json.Unmarshal(b, &parsed); err != nil {
		return parsed, err
	}
	if parsed.Schema != secretsSchemaVersion {
		return parsed, fmt.Errorf("secrets_schema_unsupported: %d", parsed.Schema)
	}
	return parsed, nil
}

func loadSecretsTokenForConnect(dir string) (string, error) {
	secretsPath := filepath.Join(ResolveHotDir(dir), secretsFileName)
	loaded, err := loadSecretsFile(secretsPath)
	if err != nil {
		loaded, err = loadSecretsFile(secretsPath + ".bak")
		if err != nil {
			return "", err
		}
	}
	if strings.TrimSpace(loaded.Token) == "" {
		return "", errors.New("invalid_token")
	}
	return loaded.Token, nil
}

func archiveUnreadableSecrets(path string) (string, error) {
	if _, err := os.Stat(path); err != nil {
		return "", nil
	}
	stamp := time.Now().UTC().Format("20060102-150405")
	archived := fmt.Sprintf("%s.unreadable-%s-%s", path, stamp, randomToken()[:6])
	if err := safefs.Rename(path, archived); err != nil {
		return "", err
	}
	_ = restrictFileToCurrentUser(archived)
	return archived, nil
}

func secretsFromConfig(cfg Config) persistedSecrets {
	var chanKeys map[string]string
	for _, ch := range cfg.Channels {
		if ch.ID != "" && ch.APIKey != "" {
			if chanKeys == nil {
				chanKeys = map[string]string{}
			}
			chanKeys[ch.ID] = ch.APIKey
		}
	}
	return persistedSecrets{
		Schema:      secretsSchemaVersion,
		Token:       cfg.Token,
		ChannelKeys: chanKeys,
	}
}

func secretsDigest(sec persistedSecrets) ([32]byte, error) {
	if len(sec.ChannelKeys) == 0 {
		sec.ChannelKeys = nil
	}
	sec.Schema = secretsSchemaVersion
	b, err := json.Marshal(sec)
	if err != nil {
		return [32]byte{}, err
	}
	return sha256.Sum256(b), nil
}

func writeProtectedFileAtomic(target string, data []byte, backupValidJSON bool) error {
	tmp := fmt.Sprintf("%s.%s.tmp", target, randomToken()[:12])
	defer func() { _ = safefs.Remove(tmp) }()
	if err := writeSyncedFile(tmp, data, 0600); err != nil {
		return err
	}
	if err := restrictFileToCurrentUser(tmp); err != nil {
		return err
	}
	if backupValidJSON {
		if prev, readErr := os.ReadFile(target); readErr == nil && len(bytes.TrimSpace(prev)) > 0 {
			var check map[string]any
			if json.Unmarshal(prev, &check) == nil {
				bakTmp := fmt.Sprintf("%s.%s.bak.tmp", target, randomToken()[:12])
				if writeSyncedFile(bakTmp, prev, 0600) == nil && restrictFileToCurrentUser(bakTmp) == nil {
					_ = safefs.Rename(bakTmp, target+".bak")
				}
				_ = safefs.Remove(bakTmp)
			}
		}
	}
	return safefs.Rename(tmp, target)
}

func (a *App) saveSecretsLocked() error {
	a.mu.Lock()
	sec := secretsFromConfig(a.config)
	a.mu.Unlock()
	return a.saveSecretsForLocked(sec)
}

func (a *App) saveSecretsForLocked(sec persistedSecrets) error {
	a.mu.Lock()
	prevHash := a.lastSecretsHash
	hasPrevHash := a.hasSecretsHash
	a.mu.Unlock()

	plainSum, err := secretsDigest(sec)
	if err != nil {
		return err
	}
	if hasPrevHash && prevHash == plainSum {
		if _, statErr := os.Stat(a.secretsPath); statErr == nil {
			return nil
		}
	}

	// Berth plugin secrets.json (schema 2): protected by restrictive file permissions
	// and Berth ADR 0115 declarative destruction.
	payload := persistedSecrets{
		Schema:      secretsSchemaVersion,
		Token:       sec.Token,
		ChannelKeys: sec.ChannelKeys,
	}
	b, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	if err := writeProtectedFileAtomic(a.secretsPath, b, true); err != nil {
		return err
	}
	a.mu.Lock()
	a.lastSecretsHash = plainSum
	a.hasSecretsHash = true
	a.mu.Unlock()
	return nil
}

func (a *App) secretValuesLocked() []string {
	var out []string
	if a.config.Token != "" {
		out = append(out, a.config.Token)
	}
	for _, ch := range a.config.Channels {
		if ch.APIKey != "" {
			out = append(out, ch.APIKey)
		}
	}
	return out
}

var clientTokenRe = regexp.MustCompile(`mst_[0-9A-Za-z]{43}`)

func redactSecretValues(s string, secrets []string) string {
	for _, sec := range secrets {
		if sec != "" {
			s = strings.ReplaceAll(s, sec, "[redacted]")
		}
	}
	return clientTokenRe.ReplaceAllString(s, "[redacted]")
}

func (a *App) redactSecretsLocked(s string) string {
	return redactSecretValues(s, a.secretValuesLocked())
}
