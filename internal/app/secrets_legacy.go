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
	if !out.presence.any() {
		return out
	}
	if rawCfg, err := json.Marshal(root.Config); err == nil {
		var legacyCfg struct {
			Token           string           `json:"token"`
			CloudAPIKey     string           `json:"cloud_api_key"`
			DeepLKey        string           `json:"deepl_key"`
			ExtensionTokens []ExtensionGrant `json:"extension_tokens"`
		}
		if json.Unmarshal(rawCfg, &legacyCfg) == nil {
			out.data = persistedSecrets{
				Schema:          secretsSchemaVersionStandalone,
				Token:           legacyCfg.Token,
				CloudAPIKey:     legacyCfg.CloudAPIKey,
				DeepLKey:        legacyCfg.DeepLKey,
				ExtensionTokens: legacyCfg.ExtensionTokens,
			}
		}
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
	return parseSecretPresence(root.Config).any()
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
	if presence.cloudAPIKey && isProtectedSecretRef(in.CloudAPIKey) {
		pending.CloudAPIKey = in.CloudAPIKey
		mask.cloudAPIKey = true
		hasAny = true
	}
	if presence.deeplKey && isProtectedSecretRef(in.DeepLKey) {
		pending.DeepLKey = in.DeepLKey
		mask.deeplKey = true
		hasAny = true
	}
	if presence.extensionTokens {
		for _, g := range in.ExtensionTokens {
			if isProtectedSecretRef(g.Token) {
				pending.ExtensionTokens = append(pending.ExtensionTokens, g)
				mask.extensionTokens = true
				hasAny = true
			}
		}
	}
	return pending, mask, hasAny
}
