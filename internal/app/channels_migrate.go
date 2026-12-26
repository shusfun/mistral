package app

import (
	"encoding/json"
	"net/url"
	"strings"

	"github.com/shusfun/mistral/internal/store"
)

type legacyExtensionGrant struct {
	ID          string `json:"id"`
	ExtensionID string `json:"extension_id"`
	Token       string `json:"token"`
	Label       string `json:"label,omitempty"`
	CreatedAt   string `json:"created_at"`
}

// legacyConfigEnvelope decodes deprecated state.json fields once during load so
// Config itself keeps zero dual-track fields.
type legacyConfigEnvelope struct {
	CloudAPIURL       *string                `json:"cloud_api_url"`
	CloudAPIKey       *string                `json:"cloud_api_key"`
	CloudModel        *string                `json:"cloud_model"`
	CloudServiceType  *string                `json:"cloud_service_type"`
	DeepLURL          *string                `json:"deepl_url"`
	DeepLKey          *string                `json:"deepl_key"`
	TranslateRouting  *string                `json:"translate_routing"`
	ExtensionTokens   []legacyExtensionGrant `json:"extension_tokens"`
	ColdStartFastlane *bool                  `json:"cold_start_fastlane"`
	CacheFallbackAny  *bool                  `json:"cache_fallback_any"`
	Channels          []struct {
		Params *struct {
			Temperature    float64 `json:"temperature"`
			TemperatureSet *bool   `json:"temperature_set"`
		} `json:"params"`
	} `json:"channels"`
}

func migratePersistedConfig(rawConfig json.RawMessage, cfg *Config) ([]store.LegacyScopeMapping, bool, error) {
	sm, _, mig, err := migratePersistedConfigForMode(rawConfig, cfg, false)
	return sm, mig, err
}

func migratePersistedConfigForMode(rawConfig json.RawMessage, cfg *Config, pluginMode bool) ([]store.LegacyScopeMapping, []legacyClientGrant, bool, error) {
	unprotectMig := func(stored string) (string, error) {
		if pluginMode && isProtectedSecretRef(stored) {
			return stored, nil
		}
		v, _, err := unprotectSecretForMode(stored, false)
		return v, err
	}
	if len(rawConfig) == 0 {
		cfg.ColdStartFastlane = true
		cfg.CacheFallbackAny = true
		return nil, nil, false, nil
	}
	var env legacyConfigEnvelope
	if err := json.Unmarshal(rawConfig, &env); err != nil {
		return nil, nil, false, err
	}

	if env.ColdStartFastlane == nil {
		cfg.ColdStartFastlane = true
	}
	if env.CacheFallbackAny == nil {
		cfg.CacheFallbackAny = true
	}

	migrated := false
	var scopeMappings []store.LegacyScopeMapping

	// One-time migration for channel params.temperature_set (ADR / V2-common A2):
	// legacy configs without temperature_set treat temperature==0 as unset (do not send),
	// and temperature>0 as explicitly set (temperature_set=true).
	if len(env.Channels) == len(cfg.Channels) {
		for i := range env.Channels {
			rp := env.Channels[i].Params
			if rp != nil && rp.TemperatureSet == nil && cfg.Channels[i].Params.Temperature > 0 {
				cfg.Channels[i].Params.TemperatureSet = true
				migrated = true
			}
		}
	}

	// Migrate legacy extension_tokens -> legacyClientGrant (imported into auth.db).
	var migratedClients []legacyClientGrant
	if len(env.ExtensionTokens) > 0 {
		migrated = true
		seen := make(map[string]bool, len(env.ExtensionTokens))
		for _, old := range env.ExtensionTokens {
			cid := strings.ToLower(strings.TrimSpace(old.ExtensionID))
			key := clientTypeBrowserExtension + ":" + cid
			if cid == "" || seen[key] {
				continue
			}
			tok, err := unprotectMig(old.Token)
			if err != nil {
				return nil, nil, false, err
			}
			var raw struct {
				CreatedAt json.RawMessage `json:"created_at"`
			}
			_ = json.Unmarshal([]byte(`{"created_at":"`+old.CreatedAt+`"}`), &raw)
			g := legacyClientGrant{
				ID:         old.ID,
				ClientType: clientTypeBrowserExtension,
				ClientID:   cid,
				Token:      tok,
				Label:      old.Label,
			}
			if g.ID == "" {
				g.ID = randomToken()[:12]
			}
			_ = json.Unmarshal(raw.CreatedAt, &g.CreatedAt)
			migratedClients = append(migratedClients, g)
			seen[key] = true
		}
	}

	hasLegacyCloudFields := env.CloudAPIURL != nil ||
		env.CloudAPIKey != nil ||
		env.CloudModel != nil ||
		env.CloudServiceType != nil ||
		env.DeepLURL != nil ||
		env.DeepLKey != nil ||
		env.TranslateRouting != nil

	if !hasLegacyCloudFields {
		return scopeMappings, migratedClients, migrated, nil
	}
	migrated = true

	// If channels/route_order already exist, just drop legacy keys on next save.
	if len(cfg.Channels) > 0 || len(cfg.RouteOrder) > 0 {
		return scopeMappings, migratedClients, migrated, nil
	}

	val := func(p *string) string {
		if p == nil {
			return ""
		}
		return strings.TrimSpace(*p)
	}
	cloudURL := val(env.CloudAPIURL)
	cloudModel := val(env.CloudModel)
	cloudKeyRaw := val(env.CloudAPIKey)
	cloudServiceType := strings.ToLower(val(env.CloudServiceType))
	deeplURL := val(env.DeepLURL)
	deeplKeyRaw := val(env.DeepLKey)
	routing := strings.ToLower(val(env.TranslateRouting))

	var llmCh *Channel
	if cloudURL != "" || cloudModel != "" || cloudKeyRaw != "" {
		ck, err := unprotectMig(cloudKeyRaw)
		if err != nil {
			return nil, nil, false, err
		}
		normBase := cloudURL
		legacyHost := ""
		if cloudURL != "" {
			if nb, h, nErr := NormalizeLLMBaseURL(cloudURL); nErr == nil {
				normBase = nb
				legacyHost = h
			} else {
				legacyHost = urlHostLower(cloudURL)
			}
		}
		label := "云端 LLM"
		if legacyHost != "" {
			label = legacyHost
		}
		ch := Channel{
			ID:       newChannelID(),
			Label:    label,
			Kind:     "llm",
			Protocol: "auto",
			BaseURL:  normBase,
			APIKey:   strings.TrimSpace(ck),
			Model:    cloudModel,
			Enabled:  true,
			Params:   defaultChannelParams(),
		}
		llmCh = &ch
		if legacyHost != "" && cloudModel != "" {
			pol := TranslationPolicyID(cloudModel)
			oldScope := "cloud:chat:" + legacyHost + ":" + cloudModel + ":" + pol
			newScope := "cloud:" + ch.ID + ":" + cloudModel + ":" + pol
			scopeMappings = append(scopeMappings, store.LegacyScopeMapping{
				OldScope: oldScope,
				NewScope: newScope,
			})
		}
	}

	var deeplCh *Channel
	if deeplKeyRaw != "" || deeplURL != "" {
		dk, err := unprotectMig(deeplKeyRaw)
		if err != nil {
			return nil, nil, false, err
		}
		dk = strings.TrimSpace(dk)
		normURL := deeplURL
		legacyHost := ""
		if ep, eErr := ResolveDeepLEndpoint(deeplURL, dk); eErr == nil {
			if u, pErr := url.Parse(ep); pErr == nil {
				legacyHost = strings.ToLower(u.Host)
			}
		} else {
			legacyHost = urlHostLower(deeplURL)
		}
		ch := Channel{
			ID:      newChannelID(),
			Label:   "DeepL",
			Kind:    "deepl",
			BaseURL: normURL,
			APIKey:  dk,
			Enabled: true,
			Params:  defaultChannelParams(),
		}
		deeplCh = &ch
		if legacyHost != "" {
			scopeMappings = append(scopeMappings, store.LegacyScopeMapping{
				OldScope: "cloud:deepl:" + legacyHost + ":deepl",
				NewScope: "cloud:" + ch.ID + ":deepl",
			})
		}
	}

	var orderedIDs []string
	if cloudServiceType == "deepl" {
		if deeplCh != nil {
			cfg.Channels = append(cfg.Channels, *deeplCh)
			orderedIDs = append(orderedIDs, deeplCh.ID)
		}
		if llmCh != nil {
			cfg.Channels = append(cfg.Channels, *llmCh)
			orderedIDs = append(orderedIDs, llmCh.ID)
		}
	} else {
		if llmCh != nil {
			cfg.Channels = append(cfg.Channels, *llmCh)
			orderedIDs = append(orderedIDs, llmCh.ID)
		}
		if deeplCh != nil {
			cfg.Channels = append(cfg.Channels, *deeplCh)
			orderedIDs = append(orderedIDs, deeplCh.ID)
		}
	}

	switch routing {
	case "cloud-only":
		cfg.RouteOrder = orderedIDs
	case "local-only":
		cfg.RouteOrder = []string{"local"}
	default: // "local-first" or empty
		cfg.RouteOrder = append([]string{"local"}, orderedIDs...)
	}

	return scopeMappings, migratedClients, true, nil
}
