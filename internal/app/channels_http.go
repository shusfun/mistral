package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"strings"
	"time"
)

var errProbeChannelDeleted = errors.New("channel_not_found")
var errProbeChannelStale = errors.New("channel_stale")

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

func validateChannelParams(p ChannelParams) (ChannelParams, bool) {
	if math.IsNaN(p.Temperature) || math.IsInf(p.Temperature, 0) || p.Temperature < 0 || p.Temperature > 2 {
		return ChannelParams{}, false
	}
	if p.MaxTokens < 0 || p.MaxTokens > 65536 {
		return ChannelParams{}, false
	}
	return p, true
}

func validateChannelDetected(in map[string]string) (map[string]string, bool) {
	if in == nil {
		return nil, true
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		mk := strings.TrimSpace(k)
		pv := strings.TrimSpace(strings.ToLower(v))
		if mk == "" || !validChannelProtocol(pv) || pv == "auto" {
			return nil, false
		}
		out[mk] = pv
	}
	return out, true
}

func sanitizeAndValidateChannelModels(in *ChannelModels) (*ChannelModels, bool) {
	if in == nil {
		return nil, true
	}
	seen := make(map[string]bool, len(in.Items))
	items := make([]ChannelModelItem, 0, len(in.Items))
	for _, raw := range in.Items {
		id := strings.TrimSpace(raw.ID)
		if id == "" || seen[id] {
			continue
		}
		status := strings.TrimSpace(strings.ToLower(raw.Status))
		if status == "" {
			status = "untested"
		}
		switch status {
		case "untested", "ok", "failed":
		default:
			return nil, false
		}
		label := strings.TrimSpace(raw.Label)
		if label == "" {
			label = id
		}
		adaptations, adOK := normalizeAdaptations(raw.Adaptations)
		if !adOK {
			return nil, false
		}
		seen[id] = true
		items = append(items, ChannelModelItem{
			ID:          id,
			Label:       label,
			Status:      status,
			Error:       raw.Error,
			TestedAt:    raw.TestedAt,
			LatencyMs:   raw.LatencyMs,
			Adaptations: adaptations,
		})
	}
	return &ChannelModels{
		FetchedAt: in.FetchedAt,
		Items:     items,
	}, true
}

func insertRouteBeforeLocal(order []string, id string) []string {
	for i, rid := range order {
		if rid == "local" {
			out := make([]string, 0, len(order)+1)
			out = append(out, order[:i]...)
			out = append(out, id)
			out = append(out, order[i:]...)
			return out
		}
	}
	return append(append([]string(nil), order...), id)
}

func (a *App) channelsSaveHandler(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var req struct {
		Channel channelSavePayload `json:"channel"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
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

	var validatedParams *ChannelParams
	if in.Params != nil {
		vp, ok := validateChannelParams(*in.Params)
		if !ok {
			fail(w, 400, "invalid_params")
			return
		}
		validatedParams = &vp
	}
	validatedDetected, detOK := validateChannelDetected(in.Detected)
	if !detOK {
		fail(w, 400, "invalid_protocol")
		return
	}
	validatedModels, modelsOK := sanitizeAndValidateChannelModels(in.Models)
	if !modelsOK {
		fail(w, 400, "invalid_params")
		return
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
	var orderCopy []string
	var fastlane bool
	shouldResetBreaker := false
	shouldResetLimiter := false

	_, err := root.persistConfigChange(func(cfg *Config) (bool, func(*Config), error) {
		if isNew {
			id = newUniqueChannelID(cfg.Channels)
			enabled := true
			if in.Enabled != nil {
				enabled = *in.Enabled
			}
			params := defaultChannelParams()
			if validatedParams != nil {
				params = *validatedParams
			}
			ch := Channel{
				ID:       id,
				Label:    label,
				Kind:     kind,
				Protocol: proto,
				BaseURL:  normBase,
				Model:    model,
				Enabled:  enabled,
				Detected: validatedDetected,
				Models:   validatedModels,
				Params:   params,
			}
			if keyMode == "set" {
				ch.APIKey = newKey
			}
			cfg.Channels = append(cfg.Channels, ch)
			cfg.RouteOrder = insertRouteBeforeLocal(cfg.RouteOrder, id)
			saved = cloneChannel(ch)
			orderCopy = append([]string(nil), cfg.RouteOrder...)
			fastlane = cfg.ColdStartFastlane
			shouldResetBreaker = false
			commit := func(live *Config) {
				live.Channels = append(live.Channels, cloneChannel(saved))
				live.RouteOrder = insertRouteBeforeLocal(live.RouteOrder, saved.ID)
			}
			return true, commit, nil
		}

		idx := -1
		for i := range cfg.Channels {
			if cfg.Channels[i].ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return false, nil, errProbeChannelDeleted
		}
		ch := &cfg.Channels[idx]
		prevKey := ch.APIKey
		prevEnabled := ch.Enabled
		prevParams := ch.Params
		prevKind := ch.Kind
		prevProto := normalizedProtocolOrAuto(ch.Protocol)
		prevBase := ch.BaseURL
		prevModel := ch.Model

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
		} else if validatedDetected != nil {
			ch.Detected = validatedDetected
		}
		if validatedModels != nil {
			ch.Models = validatedModels
		}
		if validatedParams != nil {
			ch.Params = *validatedParams
		}
		shouldResetBreaker = prevKind != ch.Kind ||
			prevProto != normalizedProtocolOrAuto(ch.Protocol) ||
			prevBase != ch.BaseURL ||
			prevModel != ch.Model ||
			prevEnabled != ch.Enabled ||
			strings.TrimSpace(prevKey) != strings.TrimSpace(ch.APIKey) ||
			prevParams != ch.Params
		shouldResetLimiter = prevKind != ch.Kind ||
			prevProto != normalizedProtocolOrAuto(ch.Protocol) ||
			prevModel != ch.Model ||
			prevBase != ch.BaseURL ||
			strings.TrimSpace(prevKey) != strings.TrimSpace(ch.APIKey)

		saved = cloneChannel(*ch)
		orderCopy = append([]string(nil), cfg.RouteOrder...)
		fastlane = cfg.ColdStartFastlane
		commit := func(live *Config) {
			for i := range live.Channels {
				if live.Channels[i].ID == saved.ID {
					live.Channels[i] = cloneChannel(saved)
					return
				}
			}
		}
		return true, commit, nil
	})
	if err != nil {
		if errors.Is(err, errProbeChannelDeleted) {
			fail(w, 404, "channel_not_found")
			return
		}
		slog.Warn("channel.save_failed", "channel_id", id, "error", err)
		fail(w, 500, "settings_write_failed")
		return
	}

	if shouldResetBreaker {
		// Changing connection/model/key/params resets its breaker so failed/auth-errored routes can be retried.
		// Renaming alone preserves current breaker state.
		root.ensureBreakers().reset(id)
	}
	if shouldResetLimiter {
		root.resetChannelLimiter(id)
	}
	root.notifyStatusAndLiveUrgent()
	writeJSON(w, 200, map[string]any{
		"ok":                  true,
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
	if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if strings.TrimSpace(req.ID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	id := strings.TrimSpace(req.ID)
	var nextOrder []string
	_, err := root.persistConfigChange(func(cfg *Config) (bool, func(*Config), error) {
		found := false
		next := make([]Channel, 0, len(cfg.Channels))
		for _, ch := range cfg.Channels {
			if ch.ID == id {
				found = true
				continue
			}
			next = append(next, ch)
		}
		if !found {
			return false, nil, errProbeChannelDeleted
		}
		cfg.Channels = next
		order := make([]string, 0, len(cfg.RouteOrder))
		for _, rid := range cfg.RouteOrder {
			if rid != id {
				order = append(order, rid)
			}
		}
		cfg.RouteOrder = order
		nextOrder = append([]string(nil), order...)
		commit := func(live *Config) {
			filtered := make([]Channel, 0, len(live.Channels))
			for _, ch := range live.Channels {
				if ch.ID != id {
					filtered = append(filtered, ch)
				}
			}
			live.Channels = filtered
			filteredOrder := make([]string, 0, len(live.RouteOrder))
			for _, rid := range live.RouteOrder {
				if rid != id {
					filteredOrder = append(filteredOrder, rid)
				}
			}
			live.RouteOrder = filteredOrder
		}
		return true, commit, nil
	})
	if err != nil {
		if errors.Is(err, errProbeChannelDeleted) {
			fail(w, 404, "channel_not_found")
			return
		}
		slog.Warn("channel.delete_failed", "channel_id", id, "error", err)
		fail(w, 500, "settings_write_failed")
		return
	}

	root.ensureBreakers().remove(id)
	root.removeChannelLimiter(id)
	root.notifyStatusAndLiveUrgent()
	writeJSON(w, 200, map[string]any{"ok": true, "route_order": nextOrder})
}

func (a *App) channelsOrderHandler(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var req struct {
		RouteOrder        []string `json:"route_order"`
		ColdStartFastlane *bool    `json:"cold_start_fastlane"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}

	var cleaned []string
	var fastlane bool
	var validationCode string
	_, err := root.persistConfigChange(func(cfg *Config) (bool, func(*Config), error) {
		validIDs := make(map[string]bool, len(cfg.Channels))
		for _, ch := range cfg.Channels {
			validIDs[ch.ID] = true
		}
		seen := make(map[string]bool, len(req.RouteOrder))
		localCount := 0
		nextOrder := make([]string, 0, len(req.RouteOrder))
		for _, raw := range req.RouteOrder {
			id := strings.TrimSpace(raw)
			if id == "" {
				validationCode = "invalid_route_order"
				return false, nil, errors.New(validationCode)
			}
			if id == "local" {
				localCount++
				if localCount > 1 {
					validationCode = "duplicate_route_id"
					return false, nil, errors.New(validationCode)
				}
			} else if !validIDs[id] {
				validationCode = "unknown_channel_id"
				return false, nil, errors.New(validationCode)
			}
			if seen[id] {
				validationCode = "duplicate_route_id"
				return false, nil, errors.New(validationCode)
			}
			seen[id] = true
			nextOrder = append(nextOrder, id)
		}
		cfg.RouteOrder = nextOrder
		if req.ColdStartFastlane != nil {
			cfg.ColdStartFastlane = *req.ColdStartFastlane
		}
		cleaned = append([]string(nil), nextOrder...)
		fastlane = cfg.ColdStartFastlane
		commit := func(live *Config) {
			live.RouteOrder = append([]string(nil), cleaned...)
			if req.ColdStartFastlane != nil {
				live.ColdStartFastlane = *req.ColdStartFastlane
			}
		}
		return true, commit, nil
	})
	if err != nil {
		if validationCode != "" {
			fail(w, 400, validationCode)
			return
		}
		slog.Warn("channel.order_save_failed", "error", err)
		fail(w, 500, "settings_write_failed")
		return
	}
	root.notifyStatusAndLiveUrgent()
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

// hasOverrides reports whether a probe request with id overrides any connection field (C2).
func (req channelProbeRequest) hasOverrides() bool {
	return strings.TrimSpace(req.BaseURL) != "" ||
		strings.TrimSpace(req.Protocol) != "" ||
		strings.TrimSpace(req.APIKey) != "" ||
		strings.TrimSpace(req.Kind) != ""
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
		vp, ok := validateChannelParams(*req.Params)
		if !ok {
			return Channel{}, "invalid_params"
		}
		params = vp
	}
	return Channel{Kind: kind, Protocol: proto, BaseURL: base, APIKey: key, Model: model, Enabled: true, Params: params}, ""
}

func overlayProbeChannel(saved Channel, req channelProbeRequest, requireModel bool) (Channel, string) {
	kind := saved.Kind
	if strings.TrimSpace(req.Kind) != "" {
		kind = req.Kind
	}
	proto := saved.Protocol
	if strings.TrimSpace(req.Protocol) != "" {
		proto = req.Protocol
	}
	baseURL := saved.BaseURL
	if strings.TrimSpace(req.BaseURL) != "" {
		baseURL = req.BaseURL
	}
	model := saved.Model
	if strings.TrimSpace(req.Model) != "" {
		model = req.Model
	}
	normKind, normProto, normBase, normModel, code := normalizeChannelConnection(kind, proto, baseURL, model, requireModel)
	if code != "" {
		return Channel{}, code
	}
	key := strings.TrimSpace(saved.APIKey)
	if strings.TrimSpace(req.APIKey) != "" {
		key = strings.TrimSpace(req.APIKey)
	}
	if key == "" {
		if normKind == "deepl" {
			return Channel{}, "deepl_key_required"
		}
		return Channel{}, "cloud_key_required"
	}
	params := saved.Params
	if req.Params != nil {
		vp, ok := validateChannelParams(*req.Params)
		if !ok {
			return Channel{}, "invalid_params"
		}
		params = vp
	}
	out := cloneChannel(saved)
	out.Kind = normKind
	out.Protocol = normProto
	out.BaseURL = normBase
	out.APIKey = key
	out.Model = normModel
	out.Params = params
	if out.BaseURL != saved.BaseURL || out.Kind != saved.Kind {
		out.Detected = nil
	}
	return out, ""
}

// scrubSecret 保证错误信息里不会带出 Key，哪怕上游把它回显在报错里。
func scrubSecret(msg, secret string) string {
	if secret = strings.TrimSpace(secret); secret == "" {
		return msg
	}
	return strings.ReplaceAll(msg, secret, "[redacted]")
}

func writeChannelError(w http.ResponseWriter, status int, err error, secret string) {
	code := scrubSecret(err.Error(), secret)
	detail := routeErrorDetail(err, secret)
	attempts := extractProbeAttempts(err)
	for i := range attempts {
		attempts[i].Error = scrubSecret(attempts[i].Error, secret)
	}
	resp := map[string]any{
		"error": map[string]string{"code": code},
	}
	if detail != "" {
		resp["detail"] = detail
	}
	if len(attempts) > 0 {
		resp["attempts"] = attempts
	}
	writeJSON(w, status, resp)
}

func writeChannelTestFailure(w http.ResponseWriter, latencyMs int64, err error, secret string, updated *ChannelView) {
	attempts := extractProbeAttempts(err)
	for i := range attempts {
		attempts[i].Error = scrubSecret(attempts[i].Error, secret)
	}
	resp := map[string]any{
		"ok":         false,
		"latency_ms": latencyMs,
		"error":      scrubSecret(err.Error(), secret),
	}
	if detail := routeErrorDetail(err, secret); detail != "" {
		resp["detail"] = detail
	}
	if len(attempts) > 0 {
		resp["attempts"] = attempts
	}
	if updated != nil {
		resp["channel"] = *updated
	}
	writeJSON(w, 200, resp)
}

func (a *App) channelsModelsHandler(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var req channelProbeRequest
	if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if req.isDraft() {
		root.draftModelsHandler(w, r, req)
		return
	}
	id := strings.TrimSpace(req.ID)
	if id == "" {
		fail(w, 400, "invalid_json")
		return
	}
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

	override := req.hasOverrides()
	if override {
		var code string
		target, code = overlayProbeChannel(target, req, false)
		if code != "" {
			fail(w, 400, code)
			return
		}
	}
	if target.Kind != "llm" {
		fail(w, 400, "models_not_supported")
		return
	}
	items, err := fetchChannelModels(r.Context(), target)
	if err != nil {
		writeChannelError(w, 502, err, target.APIKey)
		return
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)
	merged := mergeChannelModels(target.Models, items, nowStr)

	// Case ③: override probe never persists and never returns channel.
	if override {
		writeJSON(w, 200, map[string]any{
			"ok":     true,
			"models": merged,
		})
		return
	}

	// Case ②: verify channel still exists and connection fields were not changed while in flight.
	var updated Channel
	persisted, err := root.persistConfigChange(func(cfg *Config) (bool, func(*Config), error) {
		idx := -1
		for i := range cfg.Channels {
			if cfg.Channels[i].ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return false, nil, errProbeChannelDeleted
		}
		if !sameChannelConnection(cfg.Channels[idx], target) {
			return false, nil, errProbeChannelStale
		}
		nextModels := mergeChannelModels(cfg.Channels[idx].Models, items, nowStr)
		merged = nextModels
		cfg.Channels[idx].Models = nextModels
		updated = cloneChannel(cfg.Channels[idx])
		commit := func(live *Config) {
			for i := range live.Channels {
				if live.Channels[i].ID == id {
					if sameChannelConnection(live.Channels[i], target) {
						live.Channels[i].Models = cloneChannel(updated).Models
					}
					return
				}
			}
		}
		return true, commit, nil
	})
	if err != nil {
		if errors.Is(err, errProbeChannelDeleted) {
			fail(w, 404, "channel_not_found")
			return
		}
		if errors.Is(err, errProbeChannelStale) {
			writeJSON(w, 200, map[string]any{
				"ok":     true,
				"models": merged,
			})
			return
		}
		slog.Warn("channel.models_save_failed", "channel_id", id, "error", err)
		fail(w, 500, "settings_write_failed")
		return
	}
	if persisted {
		root.notifyEventSubscribers()
		writeJSON(w, 200, map[string]any{
			"ok":      true,
			"models":  updated.Models,
			"channel": channelToView(updated),
		})
		return
	}
	writeJSON(w, 200, map[string]any{
		"ok":     true,
		"models": merged,
	})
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
		writeChannelError(w, 502, err, ch.APIKey)
		return
	}
	writeJSON(w, 200, map[string]any{
		"ok":     true,
		"models": mergeChannelModels(nil, items, time.Now().UTC().Format(time.RFC3339)),
	})
}

// draftTestHandler 用草稿配置翻一句样例：不记熔断、不写探测结果、不落盘、不计用量；探测到的协议随结果返回，由管理台在保存时带上。
func (a *App) draftTestHandler(w http.ResponseWriter, r *http.Request, req channelProbeRequest) {
	root := a.root()
	ch, code := req.draftChannel(strings.ToLower(strings.TrimSpace(req.Kind)) != "deepl")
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
	sample, proto, adaptations, err := root.probeChannelTranslation(r.Context(), ch, ch.Model, "Hello, world.", tgtLang, r.Header.Get("traceparent"))
	latencyMs := time.Since(started).Milliseconds()
	if err != nil {
		writeChannelTestFailure(w, latencyMs, err, ch.APIKey, nil)
		return
	}
	resp := map[string]any{
		"ok":         true,
		"protocol":   proto,
		"latency_ms": latencyMs,
		"sample":     scrubSecret(sample, ch.APIKey),
	}
	if len(adaptations) > 0 {
		resp["adaptations"] = adaptations
	}
	writeJSON(w, 200, resp)
}

func (a *App) channelsTestHandler(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var req channelProbeRequest
	if status, code := decodeStrict(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if req.isDraft() {
		root.draftTestHandler(w, r, req)
		return
	}
	id := strings.TrimSpace(req.ID)
	if id == "" {
		fail(w, 400, "invalid_json")
		return
	}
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

	override := req.hasOverrides()
	if override {
		var code string
		needModel := strings.ToLower(strings.TrimSpace(target.Kind)) != "deepl"
		if strings.TrimSpace(req.Kind) != "" {
			needModel = strings.ToLower(strings.TrimSpace(req.Kind)) != "deepl"
		}
		target, code = overlayProbeChannel(target, req, needModel)
		if code != "" {
			fail(w, 400, code)
			return
		}
	}
	testModel := strings.TrimSpace(req.Model)
	if testModel == "" {
		testModel = target.Model
	}
	if target.Kind == "deepl" {
		testModel = "deepl"
	}

	started := time.Now()
	sample, proto, adaptations, err := root.probeChannelTranslation(r.Context(), target, testModel, "Hello, world.", tgtLang, r.Header.Get("traceparent"))
	latencyMs := time.Since(started).Milliseconds()

	// Case ③: override test never persists, never updates breaker, never returns channel.
	if override {
		if err != nil {
			writeChannelTestFailure(w, latencyMs, err, target.APIKey, nil)
			return
		}
		resp := map[string]any{
			"ok":         true,
			"protocol":   proto,
			"latency_ms": latencyMs,
			"sample":     scrubSecret(sample, target.APIKey),
		}
		if len(adaptations) > 0 {
			resp["adaptations"] = adaptations
		}
		writeJSON(w, 200, resp)
		return
	}

	nowStr := time.Now().UTC().Format(time.RFC3339)
	scrubbedErr := ""
	detail := ""
	if err != nil {
		scrubbedErr = scrubSecret(err.Error(), target.APIKey)
		detail = routeErrorDetail(err, target.APIKey)
	}
	var updatedView *ChannelView
	var isCurrentModel bool
	var stale bool

	persisted, saveErr := root.persistConfigChange(func(cfg *Config) (bool, func(*Config), error) {
		idx := -1
		for i := range cfg.Channels {
			if cfg.Channels[i].ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			return false, nil, errProbeChannelDeleted
		}
		if !sameChannelConnection(cfg.Channels[idx], target) {
			return false, nil, errProbeChannelStale
		}
		isCurrentModel = cfg.Channels[idx].Kind == "deepl" || strings.TrimSpace(testModel) == strings.TrimSpace(cfg.Channels[idx].Model)
		changed := applyChannelModelTestResult(&cfg.Channels[idx], testModel, proto, err == nil, scrubbedErr, latencyMs, nowStr)
		if err == nil && len(adaptations) > 0 {
			if applyChannelModelAdaptations(&cfg.Channels[idx], testModel, adaptations) {
				changed = true
			}
		}
		if !changed {
			return false, nil, nil
		}
		savedSnapshot := cloneChannel(cfg.Channels[idx])
		v := channelToView(savedSnapshot)
		updatedView = &v
		commit := func(live *Config) {
			for i := range live.Channels {
				if live.Channels[i].ID == id {
					if sameChannelConnection(live.Channels[i], target) {
						live.Channels[i].Detected = cloneChannel(savedSnapshot).Detected
						live.Channels[i].Models = cloneChannel(savedSnapshot).Models
					}
					return
				}
			}
		}
		return true, commit, nil
	})
	if saveErr != nil {
		if errors.Is(saveErr, errProbeChannelDeleted) {
			fail(w, 404, "channel_not_found")
			return
		}
		if errors.Is(saveErr, errProbeChannelStale) {
			stale = true
		} else {
			slog.Warn("channel.test_save_failed", "channel_id", id, "error", saveErr)
			fail(w, 500, "settings_write_failed")
			return
		}
	}

	// Manual drawer tests stay isolated from the live circuit breaker and adaptive concurrency limiter.
	_ = isCurrentModel
	_ = stale
	_ = scrubbedErr
	_ = detail
	if persisted {
		root.notifyEventSubscribers()
	}

	if err != nil {
		writeChannelTestFailure(w, latencyMs, err, target.APIKey, updatedView)
		return
	}
	resp := map[string]any{
		"ok":         true,
		"protocol":   proto,
		"latency_ms": latencyMs,
		"sample":     scrubSecret(sample, target.APIKey),
	}
	if len(adaptations) > 0 {
		resp["adaptations"] = adaptations
	}
	if updatedView != nil {
		resp["channel"] = *updatedView
	}
	writeJSON(w, 200, resp)
}
