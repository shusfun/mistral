package app

import (
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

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
