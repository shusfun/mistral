package app

import "strings"

const (
	adaptationOmitTemperature     = "omit_temperature"
	adaptationMaxCompletionTokens = "max_completion_tokens"
	adaptationOmitThinking        = "omit_thinking"
	adaptationThinkingLevel       = "thinking_level"
	maxParamAdaptationRounds      = 2
)

type ChannelModelItem struct {
	ID       string `json:"id"`
	Label    string `json:"label,omitempty"`
	Status   string `json:"status"` // "untested" | "ok" | "failed"
	Error    string `json:"error,omitempty"`
	TestedAt string `json:"tested_at,omitempty"`
	// LatencyMs 是最近一次成功测试的耗时；失败或未测时为 0（不输出）。
	LatencyMs   int64    `json:"latency_ms,omitempty"`
	Adaptations []string `json:"adaptations,omitempty"`
}

type ChannelModels struct {
	FetchedAt string             `json:"fetched_at,omitempty"`
	Items     []ChannelModelItem `json:"items"`
}

type ChannelParams struct {
	Temperature     float64 `json:"temperature"`
	TemperatureSet  bool    `json:"temperature_set"`
	MaxTokens       int     `json:"max_tokens"`
	DisableThinking bool    `json:"disable_thinking"`
}

type Channel struct {
	ID       string            `json:"id"`
	Label    string            `json:"label"`
	Kind     string            `json:"kind"`               // "llm" | "deepl"
	Protocol string            `json:"protocol,omitempty"` // "auto"|"openai_chat"|"openai_responses"|"anthropic"|"gemini"
	BaseURL  string            `json:"base_url"`
	APIKey   string            `json:"api_key,omitempty"`
	Model    string            `json:"model,omitempty"`
	Enabled  bool              `json:"enabled"`
	Detected map[string]string `json:"detected,omitempty"`
	Models   *ChannelModels    `json:"models,omitempty"`
	Params   ChannelParams     `json:"params"`
}

type ChannelView struct {
	ID       string            `json:"id"`
	Label    string            `json:"label"`
	Kind     string            `json:"kind"`
	Protocol string            `json:"protocol,omitempty"`
	BaseURL  string            `json:"base_url"`
	HasKey   bool              `json:"has_key"`
	Model    string            `json:"model,omitempty"`
	Enabled  bool              `json:"enabled"`
	Detected map[string]string `json:"detected,omitempty"`
	Models   *ChannelModels    `json:"models,omitempty"`
	Params   ChannelParams     `json:"params"`
}

type routeEntry struct {
	id      string
	kind    string // "local" | "llm" | "deepl"
	channel Channel
	scope   string
	model   string
}

func newChannelID() string {
	return "ch_" + randomToken()[:8]
}

func newUniqueChannelID(existing []Channel) string {
	used := make(map[string]bool, len(existing))
	for _, ch := range existing {
		used[ch.ID] = true
	}
	for i := 0; i < 64; i++ {
		id := newChannelID()
		if id != "local" && !used[id] {
			return id
		}
	}
	return "ch_" + randomToken()[:16]
}

func normalizedProtocolOrAuto(p string) string {
	if n, ok := normalizeChannelProtocol(p); ok {
		return n
	}
	return strings.TrimSpace(strings.ToLower(p))
}

func sameChannelConnection(a, b Channel) bool {
	return a.Kind == b.Kind &&
		normalizedProtocolOrAuto(a.Protocol) == normalizedProtocolOrAuto(b.Protocol) &&
		a.BaseURL == b.BaseURL &&
		strings.TrimSpace(a.APIKey) == strings.TrimSpace(b.APIKey)
}

func validChannelAdaptation(a string) bool {
	switch a {
	case adaptationOmitTemperature, adaptationMaxCompletionTokens, adaptationOmitThinking, adaptationThinkingLevel:
		return true
	default:
		return false
	}
}

func normalizeAdaptations(in []string) ([]string, bool) {
	if len(in) == 0 {
		return nil, true
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		v := strings.TrimSpace(raw)
		if v == "" {
			continue
		}
		if !validChannelAdaptation(v) {
			return nil, false
		}
		if seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	if len(out) == 0 {
		return nil, true
	}
	return out, true
}

func mergeAdaptationLists(existing, learned []string) ([]string, bool) {
	base, _ := normalizeAdaptations(existing)
	next, _ := normalizeAdaptations(learned)
	if len(next) == 0 {
		return base, false
	}
	seen := make(map[string]bool, len(base)+len(next))
	out := make([]string, 0, len(base)+len(next))
	hasOmitThinking := false
	for _, v := range next {
		if v == adaptationOmitThinking {
			hasOmitThinking = true
			break
		}
	}
	for _, v := range base {
		if hasOmitThinking && v == adaptationThinkingLevel {
			continue
		}
		if !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	for _, v := range next {
		if hasOmitThinking && v == adaptationThinkingLevel {
			continue
		}
		if !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	changed := len(out) != len(base)
	if !changed {
		for i := range out {
			if out[i] != base[i] {
				changed = true
				break
			}
		}
	}
	return out, changed
}

func channelModelAdaptations(ch Channel, model string) []string {
	if ch.Models == nil || model == "" {
		return nil
	}
	for _, it := range ch.Models.Items {
		if it.ID == model {
			out, _ := normalizeAdaptations(it.Adaptations)
			return out
		}
	}
	return nil
}

func applyChannelModelAdaptations(ch *Channel, model string, adaptations []string) bool {
	if ch == nil || ch.Kind != "llm" || model == "" || len(adaptations) == 0 {
		return false
	}
	if ch.Models == nil {
		ch.Models = &ChannelModels{}
	}
	for j := range ch.Models.Items {
		if ch.Models.Items[j].ID == model {
			merged, changed := mergeAdaptationLists(ch.Models.Items[j].Adaptations, adaptations)
			if changed {
				ch.Models.Items[j].Adaptations = merged
			}
			return changed
		}
	}
	merged, _ := normalizeAdaptations(adaptations)
	if len(merged) == 0 {
		return false
	}
	ch.Models.Items = append(ch.Models.Items, ChannelModelItem{
		ID:          model,
		Label:       model,
		Status:      "untested",
		Adaptations: merged,
	})
	return true
}

func defaultChannelParams() ChannelParams {
	return ChannelParams{
		Temperature:     0,
		TemperatureSet:  false,
		MaxTokens:       0,
		DisableThinking: true,
	}
}

func cloneChannel(ch Channel) Channel {
	cp := ch
	if ch.Detected != nil {
		cp.Detected = make(map[string]string, len(ch.Detected))
		for k, v := range ch.Detected {
			cp.Detected[k] = v
		}
	}
	if ch.Models != nil {
		items := make([]ChannelModelItem, len(ch.Models.Items))
		for i, it := range ch.Models.Items {
			cpItem := it
			if len(it.Adaptations) > 0 {
				cpItem.Adaptations = append([]string(nil), it.Adaptations...)
			}
			items[i] = cpItem
		}
		cp.Models = &ChannelModels{
			FetchedAt: ch.Models.FetchedAt,
			Items:     items,
		}
	}
	return cp
}

func cloneChannels(in []Channel) []Channel {
	if len(in) == 0 {
		return nil
	}
	out := make([]Channel, len(in))
	for i := range in {
		out[i] = cloneChannel(in[i])
	}
	return out
}

func channelToView(ch Channel) ChannelView {
	cp := cloneChannel(ch)
	return ChannelView{
		ID:       cp.ID,
		Label:    cp.Label,
		Kind:     cp.Kind,
		Protocol: cp.Protocol,
		BaseURL:  cp.BaseURL,
		HasKey:   strings.TrimSpace(ch.APIKey) != "",
		Model:    cp.Model,
		Enabled:  cp.Enabled,
		Detected: cp.Detected,
		Models:   cp.Models,
		Params:   cp.Params,
	}
}

func validChannelProtocol(p string) bool {
	switch p {
	case "auto", "openai_chat", "openai_responses", "anthropic", "gemini":
		return true
	default:
		return false
	}
}

func normalizeChannelProtocol(p string) (string, bool) {
	p = strings.TrimSpace(strings.ToLower(p))
	if p == "" {
		return "auto", true
	}
	return p, validChannelProtocol(p)
}

func isChannelConfigured(ch Channel) bool {
	if ch.Kind == "deepl" {
		return strings.TrimSpace(ch.APIKey) != ""
	}
	if ch.Kind == "llm" {
		return strings.TrimSpace(ch.BaseURL) != "" &&
			strings.TrimSpace(ch.Model) != "" &&
			strings.TrimSpace(ch.APIKey) != ""
	}
	return false
}

func hasAnyEnabledCloudChannel(cfg Config) bool {
	byID := make(map[string]Channel, len(cfg.Channels))
	for _, ch := range cfg.Channels {
		byID[ch.ID] = ch
	}
	for _, id := range cfg.RouteOrder {
		if id == "local" {
			continue
		}
		if ch, ok := byID[id]; ok && ch.Enabled && isChannelConfigured(ch) {
			return true
		}
	}
	return false
}

func channelCacheScope(ch Channel) string {
	if ch.ID == "" || !isChannelConfigured(ch) {
		return ""
	}
	if ch.Kind == "deepl" {
		return "cloud:" + ch.ID + ":deepl"
	}
	model := strings.TrimSpace(ch.Model)
	return "cloud:" + ch.ID + ":" + model + ":" + TranslationPolicyID(model)
}

func deriveLegacyRoutingLabel(cfg Config) string {
	hasLocal := false
	hasCloud := false
	byID := make(map[string]Channel, len(cfg.Channels))
	for _, ch := range cfg.Channels {
		byID[ch.ID] = ch
	}
	for _, id := range cfg.RouteOrder {
		if id == "local" {
			hasLocal = true
		} else if ch, ok := byID[id]; ok && ch.Enabled && isChannelConfigured(ch) {
			hasCloud = true
		}
	}
	if hasCloud && !hasLocal {
		return "cloud-only"
	}
	if hasLocal && !hasCloud {
		return "local-only"
	}
	return "local-first"
}
