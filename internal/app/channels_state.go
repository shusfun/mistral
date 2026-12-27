package app

import (
	"log/slog"
	"strings"
	"time"
)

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
