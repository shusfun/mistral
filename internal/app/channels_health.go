package app

import (
	"net/url"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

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
