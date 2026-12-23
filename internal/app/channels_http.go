package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

func (a *App) channelsListHandler(w http.ResponseWriter, _ *http.Request) {
	root := a.root()
	root.mu.Lock()
	views := make([]ChannelView, len(root.config.Channels))
	for i, ch := range root.config.Channels {
		views[i] = channelToView(ch)
	}
	order := append([]string(nil), root.config.RouteOrder...)
	fastlane := root.config.ColdStartFastlane
	fallbackAny := root.config.CacheFallbackAny
	root.mu.Unlock()

	writeJSON(w, 200, map[string]any{
		"channels":            views,
		"route_order":         order,
		"cold_start_fastlane": fastlane,
		"cache_fallback_any":  fallbackAny,
		"health":              root.routeHealthSnapshot(),
	})
}

type channelSavePayload struct {
	ID       string            `json:"id"`
	Label    string            `json:"label"`
	Kind     string            `json:"kind"`
	Protocol string            `json:"protocol"`
	BaseURL  string            `json:"base_url"`
	APIKey   json.RawMessage   `json:"api_key"`
	Model    string            `json:"model"`
	Enabled  *bool             `json:"enabled"`
	Detected map[string]string `json:"detected"`
	Models   *ChannelModels    `json:"models"`
	Params   *ChannelParams    `json:"params"`
}

func (a *App) channelsSaveHandler(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var req struct {
		Channel channelSavePayload `json:"channel"`
	}
	if err := decode(r, &req); err != nil {
		fail(w, 400, "invalid_json")
		return
	}
	in := req.Channel
	kind, proto, normBase, model, code := normalizeChannelConnection(in.Kind, in.Protocol, in.BaseURL, in.Model, true)
	if code != "" {
		fail(w, 400, code)
		return
	}

	// Distinguish omitted/empty (keep existing key), explicit null (clear key), and non-empty string (replace key).
	keyMode := "keep"
	newKey := ""
	if len(in.APIKey) > 0 {
		trimmedRaw := bytes.TrimSpace(in.APIKey)
		if bytes.Equal(trimmedRaw, []byte("null")) {
			keyMode = "clear"
		} else {
			var s string
			if err := json.Unmarshal(trimmedRaw, &s); err != nil {
				fail(w, 400, "invalid_api_key")
				return
			}
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				keyMode = "set"
				newKey = trimmed
			}
		}
	}

	label := strings.TrimSpace(in.Label)
	if label == "" {
		if kind == "deepl" {
			label = "DeepL"
		} else if h := urlHostLower(normBase); h != "" {
			label = h
		} else {
			label = model
		}
	}

	id := strings.TrimSpace(in.ID)
	isNew := id == ""
	var saved Channel

	root.mu.Lock()
	if isNew {
		id = newChannelID()
		enabled := true
		if in.Enabled != nil {
			enabled = *in.Enabled
		}
		params := defaultChannelParams()
		if in.Params != nil {
			params = *in.Params
			if params.Temperature < 0 {
				params.Temperature = 0
			}
			if params.MaxTokens < 0 {
				params.MaxTokens = 0
			}
		}
		ch := Channel{
			ID:       id,
			Label:    label,
			Kind:     kind,
			Protocol: proto,
			BaseURL:  normBase,
			Model:    model,
			Enabled:  enabled,
			Detected: in.Detected,
			Models:   in.Models,
			Params:   params,
		}
		if keyMode == "set" {
			ch.APIKey = newKey
		}
		root.config.Channels = append(root.config.Channels, ch)
		root.config.RouteOrder = append(root.config.RouteOrder, id)
		saved = cloneChannel(ch)
	} else {
		idx := -1
		for i := range root.config.Channels {
			if root.config.Channels[i].ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			root.mu.Unlock()
			fail(w, 404, "channel_not_found")
			return
		}
		ch := &root.config.Channels[idx]
		baseChanged := ch.BaseURL != normBase || ch.Kind != kind
		ch.Label = label
		ch.Kind = kind
		ch.Protocol = proto
		ch.BaseURL = normBase
		ch.Model = model
		if in.Enabled != nil {
			ch.Enabled = *in.Enabled
		}
		switch keyMode {
		case "clear":
			ch.APIKey = ""
		case "set":
			ch.APIKey = newKey
		}
		if baseChanged {
			ch.Detected = nil
		} else if in.Detected != nil {
			ch.Detected = in.Detected
		}
		if in.Models != nil {
			ch.Models = in.Models
		}
		if in.Params != nil {
			p := *in.Params
			if p.Temperature < 0 {
				p.Temperature = 0
			}
			if p.MaxTokens < 0 {
				p.MaxTokens = 0
			}
			ch.Params = p
		}
		saved = cloneChannel(*ch)
	}
	orderCopy := append([]string(nil), root.config.RouteOrder...)
	fastlane := root.config.ColdStartFastlane
	root.mu.Unlock()

	// Changing a channel resets its breaker so failed/auth-errored routes can be retried.
	root.ensureBreakers().reset(id)

	if err := root.save(); err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	root.notifyEventSubscribers()
	writeJSON(w, 200, map[string]any{
		"channel":             channelToView(saved),
		"route_order":         orderCopy,
		"cold_start_fastlane": fastlane,
	})
}

func (a *App) channelsDeleteHandler(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var req struct {
		ID string `json:"id"`
	}
	if err := decode(r, &req); err != nil || strings.TrimSpace(req.ID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	id := strings.TrimSpace(req.ID)
	root.mu.Lock()
	found := false
	next := make([]Channel, 0, len(root.config.Channels))
	for _, ch := range root.config.Channels {
		if ch.ID == id {
			found = true
			continue
		}
		next = append(next, ch)
	}
	if !found {
		root.mu.Unlock()
		fail(w, 404, "channel_not_found")
		return
	}
	root.config.Channels = next
	nextOrder := make([]string, 0, len(root.config.RouteOrder))
	for _, rid := range root.config.RouteOrder {
		if rid != id {
			nextOrder = append(nextOrder, rid)
		}
	}
	root.config.RouteOrder = nextOrder
	root.mu.Unlock()

	root.ensureBreakers().remove(id)
	root.removeChannelSemaphore(id)
	if err := root.save(); err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	root.notifyEventSubscribers()
	writeJSON(w, 200, map[string]any{"ok": true, "route_order": nextOrder})
}

func (a *App) channelsOrderHandler(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var req struct {
		RouteOrder        []string `json:"route_order"`
		ColdStartFastlane *bool    `json:"cold_start_fastlane"`
	}
	if err := decode(r, &req); err != nil {
		fail(w, 400, "invalid_json")
		return
	}

	root.mu.Lock()
	validIDs := make(map[string]bool, len(root.config.Channels))
	for _, ch := range root.config.Channels {
		validIDs[ch.ID] = true
	}
	seen := make(map[string]bool, len(req.RouteOrder))
	localCount := 0
	cleaned := make([]string, 0, len(req.RouteOrder))
	for _, raw := range req.RouteOrder {
		id := strings.TrimSpace(raw)
		if id == "" {
			root.mu.Unlock()
			fail(w, 400, "invalid_route_order")
			return
		}
		if id == "local" {
			localCount++
			if localCount > 1 {
				root.mu.Unlock()
				fail(w, 400, "duplicate_route_id")
				return
			}
		} else if !validIDs[id] {
			root.mu.Unlock()
			fail(w, 400, "unknown_channel_id")
			return
		}
		if seen[id] {
			root.mu.Unlock()
			fail(w, 400, "duplicate_route_id")
			return
		}
		seen[id] = true
		cleaned = append(cleaned, id)
	}
	root.config.RouteOrder = cleaned
	if req.ColdStartFastlane != nil {
		root.config.ColdStartFastlane = *req.ColdStartFastlane
	}
	fastlane := root.config.ColdStartFastlane
	root.mu.Unlock()

	if err := root.save(); err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	root.notifyEventSubscribers()
	writeJSON(w, 200, map[string]any{
		"route_order":         cleaned,
		"cold_start_fastlane": fastlane,
	})
}

// normalizeChannelConnection 是保存与草稿请求共用的连接校验：类型、协议、地址规范化（只允许 https 或回环 http）和模型。
// 返回非空 code 时调用方按 400 报错。
func normalizeChannelConnection(rawKind, rawProtocol, rawBaseURL, rawModel string, requireModel bool) (kind, proto, base, model, code string) {
	kind = strings.TrimSpace(strings.ToLower(rawKind))
	if kind != "llm" && kind != "deepl" {
		return "", "", "", "", "invalid_channel_kind"
	}
	base = strings.TrimSpace(rawBaseURL)
	model = strings.TrimSpace(rawModel)
	if kind == "deepl" {
		if base != "" {
			if _, err := ResolveDeepLEndpoint(base, ""); err != nil {
				return "", "", "", "", "invalid_endpoint"
			}
		}
		return kind, "", base, "", ""
	}
	var ok bool
	if proto, ok = normalizeChannelProtocol(rawProtocol); !ok {
		return "", "", "", "", "invalid_protocol"
	}
	var err error
	if base, _, err = NormalizeLLMBaseURL(rawBaseURL); err != nil {
		return "", "", "", "", "invalid_endpoint"
	}
	if requireModel && model == "" {
		return "", "", "", "", "model_required"
	}
	return kind, proto, base, model, ""
}

// channelProbeRequest 带 id 时针对已保存渠道；不带 id 时是新增抽屉里的草稿配置，只用来请求上游。
type channelProbeRequest struct {
	ID       string         `json:"id"`
	Kind     string         `json:"kind"`
	Protocol string         `json:"protocol"`
	BaseURL  string         `json:"base_url"`
	APIKey   string         `json:"api_key"`
	Model    string         `json:"model"`
	Params   *ChannelParams `json:"params"`
}

func (req channelProbeRequest) isDraft() bool {
	return strings.TrimSpace(req.ID) == "" && strings.TrimSpace(req.Kind) != ""
}

// draftChannel 把草稿入参校验成一个只存在于本次请求的渠道：没有 id，不进配置，不落盘。
func (req channelProbeRequest) draftChannel(requireModel bool) (Channel, string) {
	kind, proto, base, model, code := normalizeChannelConnection(req.Kind, req.Protocol, req.BaseURL, req.Model, requireModel)
	if code != "" {
		return Channel{}, code
	}
	key := strings.TrimSpace(req.APIKey)
	if key == "" {
		if kind == "deepl" {
			return Channel{}, "deepl_key_required"
		}
		return Channel{}, "cloud_key_required"
	}
	params := defaultChannelParams()
	if req.Params != nil {
		params = *req.Params
		params.Temperature = max(params.Temperature, 0)
		params.MaxTokens = max(params.MaxTokens, 0)
	}
	return Channel{Kind: kind, Protocol: proto, BaseURL: base, APIKey: key, Model: model, Enabled: true, Params: params}, ""
}

// scrubSecret 保证错误信息里不会带出 Key，哪怕上游把它回显在报错里。
func scrubSecret(msg, secret string) string {
	if secret = strings.TrimSpace(secret); secret == "" {
		return msg
	}
	return strings.ReplaceAll(msg, secret, "[redacted]")
}

func (a *App) channelsModelsHandler(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var req channelProbeRequest
	if err := decode(r, &req); err != nil {
		fail(w, 400, "invalid_json")
		return
	}
	if req.isDraft() {
		root.draftModelsHandler(w, r, req)
		return
	}
	if strings.TrimSpace(req.ID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	id := strings.TrimSpace(req.ID)
	root.mu.Lock()
	var target Channel
	found := false
	for _, ch := range root.config.Channels {
		if ch.ID == id {
			target = cloneChannel(ch)
			found = true
			break
		}
	}
	root.mu.Unlock()
	if !found {
		fail(w, 404, "channel_not_found")
		return
	}
	if target.Kind != "llm" {
		fail(w, 400, "models_not_supported")
		return
	}
	items, err := fetchChannelModels(r.Context(), target)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)

	root.mu.Lock()
	var updated Channel
	for i := range root.config.Channels {
		if root.config.Channels[i].ID == id {
			root.config.Channels[i].Models = mergeChannelModels(root.config.Channels[i].Models, items, nowStr)
			updated = cloneChannel(root.config.Channels[i])
			break
		}
	}
	root.mu.Unlock()

	if err := root.save(); err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	root.notifyEventSubscribers()
	writeJSON(w, 200, map[string]any{"ok": true, "channel": channelToView(updated)})
}

func (a *App) draftModelsHandler(w http.ResponseWriter, r *http.Request, req channelProbeRequest) {
	ch, code := req.draftChannel(false)
	if code != "" {
		fail(w, 400, code)
		return
	}
	if ch.Kind != "llm" {
		fail(w, 400, "models_not_supported")
		return
	}
	items, err := fetchChannelModels(r.Context(), ch)
	if err != nil {
		fail(w, 502, scrubSecret(err.Error(), ch.APIKey))
		return
	}
	writeJSON(w, 200, map[string]any{
		"ok":     true,
		"models": mergeChannelModels(nil, items, time.Now().UTC().Format(time.RFC3339)),
	})
}

// draftTestHandler 用草稿配置翻一句样例：不记熔断、不写探测结果、不落盘；探测到的协议随结果返回，由管理台在保存时带上。
func (a *App) draftTestHandler(w http.ResponseWriter, r *http.Request, req channelProbeRequest) {
	root := a.root()
	ch, code := req.draftChannel(true)
	if code != "" {
		fail(w, 400, code)
		return
	}
	root.mu.Lock()
	tgtLang := root.config.DefaultTargetLang
	root.mu.Unlock()
	if tgtLang == "" {
		tgtLang = "zh-CN"
	}
	started := time.Now()
	sample, proto, err := root.translateViaChannel(r.Context(), ch, ch.Model, "Hello, world.", tgtLang, r.Header.Get("traceparent"))
	latencyMs := time.Since(started).Milliseconds()
	if err != nil {
		writeJSON(w, 200, map[string]any{
			"ok":         false,
			"protocol":   proto,
			"latency_ms": latencyMs,
			"error":      scrubSecret(err.Error(), ch.APIKey),
		})
		return
	}
	writeJSON(w, 200, map[string]any{
		"ok":         true,
		"protocol":   proto,
		"latency_ms": latencyMs,
		"sample":     scrubSecret(sample, ch.APIKey),
	})
}

func (a *App) channelsTestHandler(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var req channelProbeRequest
	if err := decode(r, &req); err != nil {
		fail(w, 400, "invalid_json")
		return
	}
	if req.isDraft() {
		root.draftTestHandler(w, r, req)
		return
	}
	if strings.TrimSpace(req.ID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	id := strings.TrimSpace(req.ID)
	root.mu.Lock()
	var target Channel
	found := false
	for _, ch := range root.config.Channels {
		if ch.ID == id {
			target = cloneChannel(ch)
			found = true
			break
		}
	}
	tgtLang := root.config.DefaultTargetLang
	root.mu.Unlock()
	if !found {
		fail(w, 404, "channel_not_found")
		return
	}
	if tgtLang == "" {
		tgtLang = "zh-CN"
	}
	testModel := strings.TrimSpace(req.Model)
	if testModel == "" {
		testModel = target.Model
	}
	if target.Kind == "deepl" {
		testModel = "deepl"
	}

	started := time.Now()
	sample, proto, err := root.translateViaChannel(r.Context(), target, testModel, "Hello, world.", tgtLang, r.Header.Get("traceparent"))
	latencyMs := time.Since(started).Milliseconds()

	if err != nil {
		root.updateChannelModelTestResult(id, testModel, proto, false, err.Error(), latencyMs)
		if isPermanentRouteError(err) {
			root.ensureBreakers().recordPermanent(id, err.Error())
		} else if isTransientRouteError(err) {
			root.ensureBreakers().recordTransient(id, err.Error(), routeErrorRetryAfter(err))
		}
		_ = root.save()
		root.notifyEventSubscribers()
		writeJSON(w, 200, map[string]any{
			"ok":         false,
			"protocol":   proto,
			"latency_ms": latencyMs,
			"error":      err.Error(),
		})
		return
	}

	root.updateChannelModelTestResult(id, testModel, proto, true, "", latencyMs)
	root.ensureBreakers().recordSuccess(id)
	_ = root.save()
	root.notifyEventSubscribers()
	writeJSON(w, 200, map[string]any{
		"ok":         true,
		"protocol":   proto,
		"latency_ms": latencyMs,
		"sample":     sample,
	})
}
