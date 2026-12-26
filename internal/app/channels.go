package app

import (
	"log/slog"
	"net/url"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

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

func (a *App) newBoundBreakerRegistry() *breakerRegistry {
	root := a.root()
	br := newBreakerRegistry()
	br.onChange = func(urgent bool) {
		if urgent {
			root.notifyStatusAndLiveUrgent()
		} else {
			root.markLiveDirty()
		}
	}
	return br
}

func (a *App) ensureBreakers() *breakerRegistry {
	root := a.root()
	root.mu.Lock()
	if root.breakers == nil {
		root.breakers = root.newBoundBreakerRegistry()
	} else {
		root.breakers.mu.Lock()
		if root.breakers.onChange == nil {
			root.breakers.onChange = func(urgent bool) {
				if urgent {
					root.notifyStatusAndLiveUrgent()
				} else {
					root.markLiveDirty()
				}
			}
		}
		root.breakers.mu.Unlock()
	}
	br := root.breakers
	root.mu.Unlock()
	return br
}

func (a *App) ensureChannelLimiter(channelID string) *cloudChannelLimiter {
	root := a.root()
	br := root.ensureBreakers()
	root.mu.Lock()
	if root.channelLimiters == nil {
		root.channelLimiters = make(map[string]*cloudChannelLimiter)
	}
	lim := root.channelLimiters[channelID]
	if lim == nil {
		lim = newCloudChannelLimiter()
		lim.now = br.nowTime
		lim.onChange = func(urgent bool) {
			if urgent {
				root.notifyStatusAndLiveUrgent()
			} else {
				root.markLiveDirty()
			}
		}
		lim.sem.onChange = func() {
			root.markLiveDirty()
		}
		root.channelLimiters[channelID] = lim
	}
	root.mu.Unlock()
	return lim
}

func (a *App) resetChannelLimiter(channelID string) {
	root := a.root()
	root.mu.Lock()
	lim := root.channelLimiters[channelID]
	root.mu.Unlock()
	if lim != nil {
		lim.reset()
	}
}

func (a *App) removeChannelLimiter(channelID string) {
	root := a.root()
	root.mu.Lock()
	delete(root.channelLimiters, channelID)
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
	root.markStatusDirty()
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
			var ad []string
			if len(prev.Adaptations) > 0 {
				ad = append([]string(nil), prev.Adaptations...)
			}
			merged = append(merged, ChannelModelItem{
				ID:          id,
				Label:       label,
				Status:      status,
				Error:       prev.Error,
				TestedAt:    prev.TestedAt,
				LatencyMs:   prev.LatencyMs,
				Adaptations: ad,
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

func (a *App) recordDetectedAndAdaptationsFor(expected Channel, model, proto string, adaptations []string) {
	saveProto := proto != "" && validChannelProtocol(proto) && proto != "auto"
	normAdapt, _ := normalizeAdaptations(adaptations)
	if expected.ID == "" || model == "" || (!saveProto && len(normAdapt) == 0) {
		return
	}
	root := a.root()
	changed, err := root.persistConfigChange(func(cfg *Config) (bool, func(*Config), error) {
		for i := range cfg.Channels {
			ch := &cfg.Channels[i]
			if ch.ID != expected.ID {
				continue
			}
			if !sameChannelConnection(*ch, expected) {
				return false, nil, nil
			}
			didChange := false
			if saveProto && (ch.Protocol == "" || ch.Protocol == "auto") {
				if ch.Detected == nil || ch.Detected[model] != proto {
					if ch.Detected == nil {
						ch.Detected = make(map[string]string)
					}
					ch.Detected[model] = proto
					didChange = true
				}
			}
			if len(normAdapt) > 0 && applyChannelModelAdaptations(ch, model, normAdapt) {
				didChange = true
			}
			if !didChange {
				return false, nil, nil
			}
			savedSnapshot := cloneChannel(*ch)
			chID := expected.ID
			commit := func(live *Config) {
				for j := range live.Channels {
					if live.Channels[j].ID != chID {
						continue
					}
					if !sameChannelConnection(live.Channels[j], expected) {
						return
					}
					if saveProto && (live.Channels[j].Protocol == "" || live.Channels[j].Protocol == "auto") {
						live.Channels[j].Detected = cloneChannel(savedSnapshot).Detected
					}
					if len(normAdapt) > 0 {
						live.Channels[j].Models = cloneChannel(savedSnapshot).Models
					}
					return
				}
			}
			return true, commit, nil
		}
		return false, nil, nil
	})
	if err != nil {
		slog.Warn("channel.probe_state_save_failed", "channel_id", expected.ID, "model", model, "error", err)
		return
	}
	if changed {
		root.notifyEventSubscribers()
	}
}

func applyChannelModelTestResult(ch *Channel, model, detectedProto string, ok bool, errMsg string, latencyMs int64, nowStr string) bool {
	if ch == nil {
		return false
	}
	status := "failed"
	if ok {
		status = "ok"
		errMsg = ""
	} else {
		latencyMs = 0
	}
	changed := false
	if ok && detectedProto != "" && validChannelProtocol(detectedProto) && detectedProto != "auto" && (ch.Protocol == "" || ch.Protocol == "auto") && ch.Kind == "llm" {
		if ch.Detected == nil {
			ch.Detected = make(map[string]string)
		}
		if ch.Detected[model] != detectedProto {
			ch.Detected[model] = detectedProto
			changed = true
		}
	}
	if ch.Kind == "llm" && model != "" {
		if ch.Models == nil {
			ch.Models = &ChannelModels{}
		}
		found := false
		for j := range ch.Models.Items {
			if ch.Models.Items[j].ID == model {
				it := &ch.Models.Items[j]
				if it.Status != status || it.Error != errMsg || it.LatencyMs != latencyMs {
					it.Status = status
					it.Error = errMsg
					it.TestedAt = nowStr
					it.LatencyMs = latencyMs
					changed = true
				}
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
			changed = true
		}
	}
	return changed
}

func (a *App) updateChannelModelTestResult(channelID, model, detectedProto string, ok bool, errMsg string, latencyMs int64) bool {
	nowStr := time.Now().UTC().Format(time.RFC3339)
	root := a.root()
	changed := false
	root.mu.Lock()
	for i := range root.config.Channels {
		if root.config.Channels[i].ID == channelID {
			changed = applyChannelModelTestResult(&root.config.Channels[i], model, detectedProto, ok, errMsg, latencyMs, nowStr)
			break
		}
	}
	root.mu.Unlock()
	return changed
}

func localInstallStatusLocked(a *App) (hasEngine bool, hasModel bool) {
	backend := a.config.Backend
	if backend == "auto" {
		backend = "cpu"
		if a.config.Engine != "" {
			for _, in := range a.installed {
				if in.Path == a.config.Engine {
					backend = in.Backend
				}
			}
		}
	}
	enginePath := a.config.Engine
	matched := false
	for _, in := range a.installed {
		if in.Kind == "engine" && in.Path == enginePath && in.Backend == backend {
			matched = true
		}
	}
	if !matched {
		enginePath = ""
		for _, in := range a.installed {
			if in.Kind == "engine" && in.Backend == backend {
				enginePath = in.Path
			}
		}
	}
	in, modelOK := a.modelLocked(a.config.Model, a.config.ModelVersion)
	return enginePath != "", modelOK && in.Path != ""
}

func isLocalNotInstalledCode(code string) bool {
	switch code {
	case "install_engine_and_model_first", "engine_missing", "model_not_installed":
		return true
	default:
		return false
	}
}

func localRouteHealth(root *App, br *breakerRegistry, localInOrder bool) RouteHealth {
	if !localInOrder {
		return RouteHealth{State: "disabled"}
	}
	now := time.Now().UTC()
	root.mu.Lock()
	st := root.state
	hasEngine, hasModel := localInstallStatusLocked(root)
	root.mu.Unlock()

	switch st.State {
	case "cooldown":
		if st.CooldownUntil != nil {
			detail := formatErrorDetail(st.Detail, "")
			if now.Before(*st.CooldownUntil) {
				u := st.CooldownUntil.UTC()
				return br.attachLastSuccess("local", RouteHealth{State: "cooldown", Until: &u, LastError: st.Error, LastErrorDetail: detail})
			}
			return br.attachLastSuccess("local", RouteHealth{State: "half_open", LastError: st.Error, LastErrorDetail: detail})
		}
	case "failed":
		detail := formatErrorDetail(st.Detail, "")
		if isLocalNotInstalledCode(st.Error) {
			return br.attachLastSuccess("local", RouteHealth{State: "disabled", LastError: st.Error, LastErrorDetail: detail})
		}
		return br.attachLastSuccess("local", RouteHealth{State: "failed", LastError: st.Error, LastErrorDetail: detail})
	case "running", "loading":
		return br.snapshot("local", true)
	}

	if !hasEngine && !hasModel {
		return RouteHealth{State: "disabled", LastError: "install_engine_and_model_first"}
	}
	if !hasEngine {
		return RouteHealth{State: "disabled", LastError: "engine_missing"}
	}
	if !hasModel {
		return RouteHealth{State: "disabled", LastError: "model_not_installed"}
	}
	return br.snapshot("local", true)
}

func channelRouteHealth(ch Channel, inOrder bool, br *breakerRegistry) RouteHealth {
	if !inOrder || !ch.Enabled {
		return RouteHealth{State: "disabled"}
	}
	if !isChannelConfigured(ch) {
		switch ch.Kind {
		case "deepl":
			if strings.TrimSpace(ch.APIKey) == "" {
				return RouteHealth{State: "failed", LastError: "deepl_key_required"}
			}
		case "llm":
			if strings.TrimSpace(ch.BaseURL) == "" {
				return RouteHealth{State: "failed", LastError: "invalid_endpoint"}
			}
			if strings.TrimSpace(ch.Model) == "" {
				return RouteHealth{State: "failed", LastError: "model_required"}
			}
			if strings.TrimSpace(ch.APIKey) == "" {
				return RouteHealth{State: "failed", LastError: "cloud_key_required"}
			}
		}
		return RouteHealth{State: "failed", LastError: "cloud_not_configured"}
	}
	return br.snapshot(ch.ID, true)
}

func isRouteAvailableForNewSegment(id string, h RouteHealth, channelsByID map[string]Channel) bool {
	state := strings.TrimSpace(h.State)
	if state == "disabled" || state == "cooldown" || state == "open" || state == "failed" {
		return false
	}
	if id == "local" {
		return true
	}
	ch, ok := channelsByID[id]
	return ok && ch.Enabled && isChannelConfigured(ch)
}

type PrimaryRoute struct {
	ID           string `json:"id"`
	Kind         string `json:"kind"` // "cloud" | "local" | "none"
	Label        string `json:"label"`
	Model        string `json:"model"`
	MinCacheTier string `json:"min_cache_tier"` // "cloud" | ""
}

func resolvePrimaryRoute(order []string, health map[string]RouteHealth, channels []Channel, localModel string) PrimaryRoute {
	byID := make(map[string]Channel, len(channels))
	for _, ch := range channels {
		byID[ch.ID] = ch
	}
	for _, id := range order {
		if !isRouteAvailableForNewSegment(id, health[id], byID) {
			continue
		}
		if id == "local" {
			return PrimaryRoute{
				ID:           "local",
				Kind:         "local",
				Label:        "本地模型",
				Model:        localModel,
				MinCacheTier: "",
			}
		}
		ch := byID[id]
		model := ch.Model
		if ch.Kind == "deepl" {
			model = "deepl"
		}
		return PrimaryRoute{
			ID:           ch.ID,
			Kind:         "cloud",
			Label:        ch.Label,
			Model:        model,
			MinCacheTier: store.CacheTierCloud,
		}
	}
	return PrimaryRoute{
		ID:           "",
		Kind:         "none",
		Label:        "",
		Model:        "",
		MinCacheTier: "",
	}
}

func isLocalFirstAvailableRoute(order []string, health map[string]RouteHealth, channels []Channel) bool {
	return resolvePrimaryRoute(order, health, channels, "").Kind == "local"
}

func (a *App) primaryRouteForRouting(routing string, health map[string]RouteHealth) PrimaryRoute {
	r := strings.TrimSpace(routing)
	root := a.root()
	if health == nil {
		health = root.routeHealthSnapshot()
	}
	root.mu.Lock()
	cfg := root.config
	channels := cloneChannels(root.config.Channels)
	cfg.Channels = channels
	cfg.RouteOrder = append([]string(nil), root.config.RouteOrder...)
	localModel := root.config.Model
	root.mu.Unlock()
	order := effectiveRouteOrder(cfg, r)
	return resolvePrimaryRoute(order, health, channels, localModel)
}

func (a *App) routeKind(routeID string) string {
	if routeID == "local" {
		return "local"
	}
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	for _, ch := range root.config.Channels {
		if ch.ID == routeID {
			if ch.Kind == "deepl" {
				return "deepl"
			}
			return "cloud"
		}
	}
	return "cloud"
}

func (a *App) shouldWarmLocal(routing string, target *App) bool {
	r := strings.TrimSpace(routing)
	if r == "cloud-only" || target == nil {
		return false
	}
	if r == "local-first" || r == "local-only" {
		return true
	}
	return a.root().primaryRouteForRouting(r, nil).Kind == "local"
}

// minCacheTierForRouting returns store.CacheTierCloud when the first available route
// is a cloud channel (or routing is explicitly "cloud-only"), so lower-tier local model
// cache entries are skipped during lookup and cross-scope fallback.
// When local is the first available route (or no route is available), returns "".
func (a *App) minCacheTierForRouting(routing string) string {
	r := strings.TrimSpace(routing)
	if r == "local-only" {
		return ""
	}
	if r == "cloud-only" {
		return store.CacheTierCloud
	}
	return a.root().primaryRouteForRouting(r, nil).MinCacheTier
}

func (a *App) routeHealthSnapshot() map[string]RouteHealth {
	root := a.root()
	br := root.ensureBreakers()
	root.mu.Lock()
	channels := cloneChannels(root.config.Channels)
	order := append([]string(nil), root.config.RouteOrder...)
	localSem := root.localSem
	limiters := make(map[string]*cloudChannelLimiter, len(root.channelLimiters))
	for id, lim := range root.channelLimiters {
		limiters[id] = lim
	}
	root.mu.Unlock()

	inOrder := make(map[string]bool, len(order))
	for _, id := range order {
		inOrder[id] = true
	}
	health := make(map[string]RouteHealth, len(channels)+1)
	lh := localRouteHealth(root, br, inOrder["local"])
	if localSem != nil {
		lh.ConcurrencyLimit, lh.Active, lh.Waiting = localSem.snapshot()
	} else {
		lh.ConcurrencyLimit = 1
	}
	health["local"] = lh
	for _, ch := range channels {
		h := channelRouteHealth(ch, inOrder[ch.ID], br)
		if !ch.Enabled || !isChannelConfigured(ch) || ch.Kind == "deepl" {
			h.ConcurrencyLimit = 0
		} else if lim := limiters[ch.ID]; lim != nil {
			var cdUntil time.Time
			h.ConcurrencyLimit, h.Active, h.Waiting, h.SuccessStreak, cdUntil = lim.snapshotDetail()
			if !cdUntil.IsZero() {
				h.LimitCooldownUntil = cdUntil.UTC().Format(time.RFC3339)
			}
		} else {
			h.ConcurrencyLimit = cloudChannelConcurrency
		}
		health[ch.ID] = h
	}
	return health
}

func (a *App) routeSummaryList() []map[string]any {
	root := a.root()
	health := root.routeHealthSnapshot()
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
			h := health["local"]
			entry := map[string]any{
				"id":    "local",
				"label": "本地模型",
				"kind":  "local",
				"model": localModel,
				"state": h.State,
			}
			if h.Until != nil {
				entry["until"] = h.Until
			}
			if h.LastError != "" {
				entry["last_error"] = h.LastError
			}
			if h.LastErrorDetail != "" {
				entry["last_error_detail"] = h.LastErrorDetail
			}
			out = append(out, entry)
			continue
		}
		ch, ok := byID[id]
		if !ok {
			continue
		}
		h := health[ch.ID]
		model := ch.Model
		if ch.Kind == "deepl" {
			model = "deepl"
		}
		entry := map[string]any{
			"id":    ch.ID,
			"label": ch.Label,
			"kind":  ch.Kind,
			"model": model,
			"state": h.State,
		}
		if h.Until != nil {
			entry["until"] = h.Until
		}
		if h.LastError != "" {
			entry["last_error"] = h.LastError
		}
		if h.LastErrorDetail != "" {
			entry["last_error_detail"] = h.LastErrorDetail
		}
		out = append(out, entry)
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
