package app

import (
	"net/url"
	"strings"
	"time"
)

const cloudChannelConcurrency = 4

type ChannelModelItem struct {
	ID       string `json:"id"`
	Label    string `json:"label,omitempty"`
	Status   string `json:"status"` // "untested" | "ok" | "failed"
	Error    string `json:"error,omitempty"`
	TestedAt string `json:"tested_at,omitempty"`
	// LatencyMs 是最近一次成功测试的耗时；失败或未测时为 0（不输出）。
	LatencyMs int64 `json:"latency_ms,omitempty"`
}

type ChannelModels struct {
	FetchedAt string             `json:"fetched_at,omitempty"`
	Items     []ChannelModelItem `json:"items"`
}

type ChannelParams struct {
	Temperature     float64 `json:"temperature"`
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

func defaultChannelParams() ChannelParams {
	return ChannelParams{
		Temperature:     0,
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
		copy(items, ch.Models.Items)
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

func effectiveRouteOrder(cfg Config, routing string) []string {
	seen := make(map[string]bool, len(cfg.RouteOrder))
	base := make([]string, 0, len(cfg.RouteOrder))
	for _, id := range cfg.RouteOrder {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		base = append(base, id)
	}
	switch strings.TrimSpace(routing) {
	case "local-only":
		for _, id := range base {
			if id == "local" {
				return []string{"local"}
			}
		}
		return []string{"local"}
	case "cloud-only":
		out := make([]string, 0, len(base))
		for _, id := range base {
			if id != "local" {
				out = append(out, id)
			}
		}
		return out
	case "local-first":
		hasLocal := false
		for _, id := range base {
			if id == "local" {
				hasLocal = true
				break
			}
		}
		if !hasLocal {
			return base
		}
		out := make([]string, 0, len(base))
		out = append(out, "local")
		for _, id := range base {
			if id != "local" {
				out = append(out, id)
			}
		}
		return out
	default:
		return base
	}
}

func (a *App) resolveRoutePlan(routing, modelParam string) (scopes []string, routes []routeEntry, target *App) {
	root := a.root()
	root.mu.Lock()
	cfg := root.config
	cfg.Channels = cloneChannels(root.config.Channels)
	cfg.RouteOrder = append([]string(nil), root.config.RouteOrder...)
	root.mu.Unlock()

	order := effectiveRouteOrder(cfg, routing)
	byID := make(map[string]Channel, len(cfg.Channels))
	for _, ch := range cfg.Channels {
		byID[ch.ID] = ch
	}
	target, _ = root.resolveDeployment(modelParam)
	localSc := localCacheScope(target)
	localModel := ""
	if target != nil {
		target.mu.Lock()
		localModel = target.config.Model
		target.mu.Unlock()
	}

	for _, id := range order {
		if id == "local" {
			routes = append(routes, routeEntry{
				id:    "local",
				kind:  "local",
				scope: localSc,
				model: localModel,
			})
			if localSc != "" {
				scopes = append(scopes, localSc)
			}
			continue
		}
		ch, ok := byID[id]
		if !ok || !ch.Enabled || !isChannelConfigured(ch) {
			continue
		}
		sc := channelCacheScope(ch)
		model := ch.Model
		if ch.Kind == "deepl" {
			model = "deepl"
		}
		routes = append(routes, routeEntry{
			id:      ch.ID,
			kind:    ch.Kind,
			channel: ch,
			scope:   sc,
			model:   model,
		})
		if sc != "" {
			scopes = append(scopes, sc)
		}
	}
	return scopes, routes, target
}

func (a *App) ensureBreakers() *breakerRegistry {
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	if root.breakers == nil {
		root.breakers = newBreakerRegistry()
	}
	return root.breakers
}

func (a *App) ensureChannelSemaphore(channelID string) *prioritySemaphore {
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	if root.channelSems == nil {
		root.channelSems = make(map[string]*prioritySemaphore)
	}
	sem := root.channelSems[channelID]
	if sem == nil {
		sem = newPrioritySemaphore()
		root.channelSems[channelID] = sem
	}
	return sem
}

func (a *App) removeChannelSemaphore(channelID string) {
	root := a.root()
	root.mu.Lock()
	delete(root.channelSems, channelID)
	root.mu.Unlock()
}

func (a *App) subscribeEvents() (chan struct{}, func()) {
	root := a.root()
	ch := make(chan struct{}, 1)
	root.eventsMu.Lock()
	if root.eventSubs == nil {
		root.eventSubs = make(map[chan struct{}]struct{})
	}
	root.eventSubs[ch] = struct{}{}
	root.eventsMu.Unlock()
	return ch, func() {
		root.eventsMu.Lock()
		delete(root.eventSubs, ch)
		root.eventsMu.Unlock()
	}
}

func (a *App) notifyEventSubscribers() {
	root := a.root()
	root.eventsMu.Lock()
	for ch := range root.eventSubs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	root.eventsMu.Unlock()
}

func mergeChannelModels(existing *ChannelModels, fetched []ChannelModelItem, fetchedAt string) *ChannelModels {
	prevByID := make(map[string]ChannelModelItem)
	if existing != nil {
		for _, it := range existing.Items {
			prevByID[it.ID] = it
		}
	}
	seen := make(map[string]bool, len(fetched))
	merged := make([]ChannelModelItem, 0, len(fetched))
	for _, it := range fetched {
		id := strings.TrimSpace(it.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		label := strings.TrimSpace(it.Label)
		if label == "" {
			label = id
		}
		if prev, ok := prevByID[id]; ok {
			status := prev.Status
			if status == "" {
				status = "untested"
			}
			merged = append(merged, ChannelModelItem{
				ID:        id,
				Label:     label,
				Status:    status,
				Error:     prev.Error,
				TestedAt:  prev.TestedAt,
				LatencyMs: prev.LatencyMs,
			})
		} else {
			merged = append(merged, ChannelModelItem{
				ID:     id,
				Label:  label,
				Status: "untested",
			})
		}
	}
	return &ChannelModels{
		FetchedAt: fetchedAt,
		Items:     merged,
	}
}

func (a *App) recordDetectedProtocol(channelID, model, proto string) {
	if channelID == "" || model == "" || proto == "" {
		return
	}
	root := a.root()
	changed := false
	root.mu.Lock()
	for i := range root.config.Channels {
		ch := &root.config.Channels[i]
		if ch.ID != channelID {
			continue
		}
		if ch.Protocol != "" && ch.Protocol != "auto" {
			break
		}
		if ch.Detected == nil {
			ch.Detected = make(map[string]string)
		}
		if ch.Detected[model] != proto {
			ch.Detected[model] = proto
			changed = true
		}
		break
	}
	root.mu.Unlock()
	if changed {
		_ = root.save()
		root.notifyEventSubscribers()
	}
}

func (a *App) updateChannelModelTestResult(channelID, model, detectedProto string, ok bool, errMsg string, latencyMs int64) {
	nowStr := time.Now().UTC().Format(time.RFC3339)
	status := "failed"
	if ok {
		status = "ok"
		errMsg = ""
	} else {
		latencyMs = 0
	}
	root := a.root()
	root.mu.Lock()
	for i := range root.config.Channels {
		ch := &root.config.Channels[i]
		if ch.ID != channelID {
			continue
		}
		if ok && detectedProto != "" && (ch.Protocol == "" || ch.Protocol == "auto") && ch.Kind == "llm" {
			if ch.Detected == nil {
				ch.Detected = make(map[string]string)
			}
			ch.Detected[model] = detectedProto
		}
		if ch.Kind == "llm" && model != "" {
			if ch.Models == nil {
				ch.Models = &ChannelModels{}
			}
			found := false
			for j := range ch.Models.Items {
				if ch.Models.Items[j].ID == model {
					ch.Models.Items[j].Status = status
					ch.Models.Items[j].Error = errMsg
					ch.Models.Items[j].TestedAt = nowStr
					ch.Models.Items[j].LatencyMs = latencyMs
					found = true
					break
				}
			}
			if !found {
				ch.Models.Items = append(ch.Models.Items, ChannelModelItem{
					ID:        model,
					Label:     model,
					Status:    status,
					Error:     errMsg,
					TestedAt:  nowStr,
					LatencyMs: latencyMs,
				})
			}
		}
		break
	}
	root.mu.Unlock()
}

func (a *App) routeHealthSnapshot() map[string]RouteHealth {
	root := a.root()
	br := root.ensureBreakers()
	root.mu.Lock()
	channels := cloneChannels(root.config.Channels)
	order := append([]string(nil), root.config.RouteOrder...)
	root.mu.Unlock()

	health := make(map[string]RouteHealth, len(channels)+1)
	localInOrder := false
	for _, id := range order {
		if id == "local" {
			localInOrder = true
			break
		}
	}
	health["local"] = br.snapshot("local", localInOrder)
	for _, ch := range channels {
		health[ch.ID] = br.snapshot(ch.ID, ch.Enabled)
	}
	return health
}

func (a *App) routeSummaryList() []map[string]any {
	root := a.root()
	br := root.ensureBreakers()
	root.mu.Lock()
	channels := cloneChannels(root.config.Channels)
	order := append([]string(nil), root.config.RouteOrder...)
	localModel := root.config.Model
	root.mu.Unlock()

	byID := make(map[string]Channel, len(channels))
	for _, ch := range channels {
		byID[ch.ID] = ch
	}
	out := make([]map[string]any, 0, len(order))
	for _, id := range order {
		if id == "local" {
			h := br.snapshot("local", true)
			out = append(out, map[string]any{
				"id":    "local",
				"label": "本地模型",
				"kind":  "local",
				"model": localModel,
				"state": h.State,
			})
			continue
		}
		ch, ok := byID[id]
		if !ok {
			continue
		}
		h := br.snapshot(ch.ID, ch.Enabled)
		model := ch.Model
		if ch.Kind == "deepl" {
			model = "deepl"
		}
		out = append(out, map[string]any{
			"id":    ch.ID,
			"label": ch.Label,
			"kind":  ch.Kind,
			"model": model,
			"state": h.State,
		})
	}
	return out
}

func urlHostLower(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Host)
}
