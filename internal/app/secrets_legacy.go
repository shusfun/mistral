package app

import (
	"bytes"
	"encoding/json"
	"os"
)

type rawLegacySecrets struct {
	data     persistedSecrets
	presence secretFieldPresence
}

func secretsSchemaForMode(pluginMode bool) int {
	if pluginMode {
		return secretsSchemaVersionPlugin
	}
	return secretsSchemaVersionStandalone
}

func extractRawLegacySecrets(b []byte) rawLegacySecrets {
	var out rawLegacySecrets
	if len(bytes.TrimSpace(b)) == 0 {
		return out
	}
	var root struct {
		Config map[string]json.RawMessage `json:"config"`
	}
	if err := json.Unmarshal(b, &root); err != nil || root.Config == nil {
		return out
	}
	out.presence = parseSecretPresence(root.Config)
	// Also inspect channels[].api_key even when top-level secret keys are absent.
	var chanEnv struct {
		Config struct {
			Channels []struct {
				ID     string `json:"id"`
				APIKey string `json:"api_key"`
			} `json:"channels"`
		} `json:"config"`
	}
	var chanKeys map[string]string
	if json.Unmarshal(b, &chanEnv) == nil {
		for _, ch := range chanEnv.Config.Channels {
			if ch.ID != "" && ch.APIKey != "" {
				if chanKeys == nil {
					chanKeys = map[string]string{}
				}
				chanKeys[ch.ID] = ch.APIKey
				out.presence.channelKeys = true
			}
		}
	}
	if !out.presence.any() {
		return out
	}
	if rawCfg, err := json.Marshal(root.Config); err == nil {
		var legacyCfg struct {
			Token        string              `json:"token"`
			ClientTokens []legacyClientGrant `json:"client_tokens"`
		}
		if json.Unmarshal(rawCfg, &legacyCfg) == nil {
			out.data = persistedSecrets{
				Schema:       secretsSchemaVersionStandalone,
				Token:        legacyCfg.Token,
				ChannelKeys:  chanKeys,
				ClientTokens: legacyCfg.ClientTokens,
			}
		}
	}
	if out.data.ChannelKeys == nil && len(chanKeys) > 0 {
		out.data.ChannelKeys = chanKeys
	}
	return out
}

func fileConfigHasLegacySecrets(path string) bool {
	b, err := os.ReadFile(path)
	if err != nil || len(bytes.TrimSpace(b)) == 0 {
		return false
	}
	var root struct {
		Config map[string]json.RawMessage `json:"config"`
	}
	if err := json.Unmarshal(b, &root); err != nil {
		return false
	}
	if parseSecretPresence(root.Config).any() {
		return true
	}
	var chanEnv struct {
		Config struct {
			Channels []struct {
				APIKey string `json:"api_key"`
			} `json:"channels"`
		} `json:"config"`
	}
	if json.Unmarshal(b, &chanEnv) == nil {
		for _, ch := range chanEnv.Config.Channels {
			if ch.APIKey != "" {
				return true
			}
		}
	}
	return false
}

func collectPendingRefs(in persistedSecrets, presence secretFieldPresence) (persistedSecrets, secretFieldPresence, bool) {
	var pending persistedSecrets
	var mask secretFieldPresence
	hasAny := false
	if presence.token && isProtectedSecretRef(in.Token) {
		pending.Token = in.Token
		mask.token = true
		hasAny = true
	}
	if presence.channelKeys {
		for id, key := range in.ChannelKeys {
			if isProtectedSecretRef(key) {
				if pending.ChannelKeys == nil {
					pending.ChannelKeys = map[string]string{}
				}
				pending.ChannelKeys[id] = key
				mask.channelKeys = true
				hasAny = true
			}
		}
	}
	if presence.clientTokens {
		for _, g := range in.ClientTokens {
			if isProtectedSecretRef(g.Token) {
				pending.ClientTokens = append(pending.ClientTokens, g)
				mask.clientTokens = true
				hasAny = true
			}
		}
	}
	return pending, mask, hasAny
}
