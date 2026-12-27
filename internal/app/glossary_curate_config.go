package app

import (
	"errors"
	"strings"
)

func defaultGlossaryCurateConfig() GlossaryCurateConfig {
	return GlossaryCurateConfig{
		Enabled:        true,
		Frequency:      "daily",
		IntervalHours:  24,
		ScheduleMode:   "idle",
		WindowStart:    "02:00",
		WindowEnd:      "06:00",
		DailyCallLimit: curateMaxCallsDefault,
		AutoAdoptMode:  "auto",
		ConfidenceMin:  curateDefaultConfMin,
	}
}

func normalizeGlossaryCurateConfig(in *GlossaryCurateConfig) GlossaryCurateConfig {
	cfg := defaultGlossaryCurateConfig()
	if in == nil {
		return cfg
	}
	cfg.Enabled = in.Enabled
	cfg.ChannelID = strings.TrimSpace(in.ChannelID)
	cfg.Model = strings.TrimSpace(in.Model)
	if in.Frequency != "" {
		cfg.Frequency = strings.TrimSpace(in.Frequency)
	}
	if in.IntervalHours > 0 {
		cfg.IntervalHours = in.IntervalHours
	}
	if in.ScheduleMode != "" {
		cfg.ScheduleMode = strings.TrimSpace(in.ScheduleMode)
	}
	if in.WindowStart != "" {
		cfg.WindowStart = strings.TrimSpace(in.WindowStart)
	}
	if in.WindowEnd != "" {
		cfg.WindowEnd = strings.TrimSpace(in.WindowEnd)
	}
	if in.DailyCallLimit > 0 {
		cfg.DailyCallLimit = in.DailyCallLimit
		cfg.DailyCallLimitSet = in.DailyCallLimitSet
	} else if in.DailyCallLimit == 0 && in.DailyCallLimitSet {
		cfg.DailyCallLimit = 0
		cfg.DailyCallLimitSet = true
	}
	if in.AutoAdoptMode != "" {
		cfg.AutoAdoptMode = strings.TrimSpace(in.AutoAdoptMode)
	}
	if in.ConfidenceMin > 0 && in.ConfidenceMin <= 1 {
		cfg.ConfidenceMin = in.ConfidenceMin
	}
	return cfg
}

func validateGlossaryCurateConfig(cfg GlossaryCurateConfig) error {
	switch cfg.Frequency {
	case "daily", "interval", "manual":
	default:
		return errors.New("glossary_invalid_curate_config")
	}
	if cfg.Frequency == "interval" && (cfg.IntervalHours < 1 || cfg.IntervalHours > 168) {
		return errors.New("glossary_invalid_curate_config")
	}
	switch cfg.ScheduleMode {
	case "idle", "window":
	default:
		return errors.New("glossary_invalid_curate_config")
	}
	if cfg.ScheduleMode == "window" {
		if !curateWindowRe.MatchString(cfg.WindowStart) || !curateWindowRe.MatchString(cfg.WindowEnd) {
			return errors.New("glossary_invalid_curate_config")
		}
	}
	if cfg.DailyCallLimit < 0 || cfg.DailyCallLimit > curateMaxCallsLimit {
		return errors.New("glossary_invalid_curate_config")
	}
	switch cfg.AutoAdoptMode {
	case "auto", "high_confidence", "all_pending":
	default:
		return errors.New("glossary_invalid_curate_config")
	}
	if cfg.ConfidenceMin <= 0 || cfg.ConfidenceMin > 1 {
		return errors.New("glossary_invalid_curate_config")
	}
	return nil
}

func (a *App) effectiveGlossaryCurateConfig() GlossaryCurateConfig {
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	if root.config.GlossaryCurate == nil {
		return defaultGlossaryCurateConfig()
	}
	return normalizeGlossaryCurateConfig(root.config.GlossaryCurate)
}

func (a *App) listCurateModelOptions() []CurateModelOption {
	root := a.root()
	root.mu.Lock()
	channels := cloneChannels(root.config.Channels)
	order := append([]string(nil), root.config.RouteOrder...)
	root.mu.Unlock()

	byID := make(map[string]Channel, len(channels))
	for _, ch := range channels {
		byID[ch.ID] = ch
	}

	var defaultChID, defaultModel string
	checkDefault := func(ch Channel) {
		if defaultChID != "" || ch.Kind != "llm" || !ch.Enabled || !isChannelConfigured(ch) {
			return
		}
		m := strings.TrimSpace(ch.Model)
		if m != "" && !SingleTextModel(m) {
			defaultChID = ch.ID
			defaultModel = m
		}
	}
	for _, id := range order {
		if ch, ok := byID[id]; ok {
			checkDefault(ch)
		}
	}
	for _, ch := range channels {
		checkDefault(ch)
	}

	out := make([]CurateModelOption, 0)
	seen := make(map[string]bool)
	addOpt := func(ch Channel, model string) {
		model = strings.TrimSpace(model)
		if model == "" || SingleTextModel(model) {
			return
		}
		key := ch.ID + "\x00" + model
		if seen[key] {
			return
		}
		seen[key] = true
		label := ch.Label
		if strings.TrimSpace(label) == "" {
			label = ch.ID
		}
		out = append(out, CurateModelOption{
			ChannelID:    ch.ID,
			ChannelLabel: label,
			Model:        model,
			Label:        label + " · " + model,
			IsDefault:    ch.ID == defaultChID && model == defaultModel,
		})
	}
	for _, ch := range channels {
		if ch.Kind != "llm" || !ch.Enabled {
			continue
		}
		if strings.TrimSpace(ch.Model) != "" {
			addOpt(ch, ch.Model)
		}
		if ch.Models != nil {
			for _, it := range ch.Models.Items {
				addOpt(ch, it.ID)
			}
		}
	}
	return out
}

func (a *App) resolveCurateTarget(cfg GlossaryCurateConfig) (Channel, string, error) {
	root := a.root()
	root.mu.Lock()
	channels := cloneChannels(root.config.Channels)
	order := append([]string(nil), root.config.RouteOrder...)
	root.mu.Unlock()

	byID := make(map[string]Channel, len(channels))
	for _, ch := range channels {
		byID[ch.ID] = ch
	}

	var ch Channel
	var model string
	if cfg.ChannelID != "" {
		found, ok := byID[cfg.ChannelID]
		if !ok || !found.Enabled || found.Kind != "llm" {
			return Channel{}, "", errors.New("curate_model_unavailable")
		}
		ch = found
		model = strings.TrimSpace(cfg.Model)
		if model == "" {
			model = strings.TrimSpace(ch.Model)
		}
	} else {
		for _, id := range order {
			if c, ok := byID[id]; ok && c.Enabled && c.Kind == "llm" && isChannelConfigured(c) && !SingleTextModel(c.Model) {
				ch = c
				model = strings.TrimSpace(c.Model)
				break
			}
		}
		if ch.ID == "" {
			for _, c := range channels {
				if c.Enabled && c.Kind == "llm" && isChannelConfigured(c) && !SingleTextModel(c.Model) {
					ch = c
					model = strings.TrimSpace(c.Model)
					break
				}
			}
		}
	}
	if ch.ID == "" || model == "" || SingleTextModel(model) {
		return Channel{}, "", errors.New("curate_model_unavailable")
	}
	if strings.TrimSpace(ch.BaseURL) == "" || strings.TrimSpace(ch.APIKey) == "" {
		return Channel{}, "", errors.New("curate_model_unavailable")
	}
	if br := root.ensureBreakers(); br != nil {
		snap := br.snapshot(ch.ID, true)
		if snap.State == "cooldown" || snap.State == "open" || snap.State == "failed" {
			return Channel{}, "", errors.New("curate_model_unavailable")
		}
	}
	return ch, model, nil
}
