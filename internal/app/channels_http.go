package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"strings"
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
