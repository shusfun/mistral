package app

import (
	"context"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

func parseHHMMMinutes(s string) (int, bool) {
	m := curateWindowRe.FindStringSubmatch(strings.TrimSpace(s))
	if len(m) != 3 {
		return 0, false
	}
	hh, _ := strconv.Atoi(m[1])
	mm, _ := strconv.Atoi(m[2])
	return hh*60 + mm, true
}

func inScheduleWindow(now time.Time, startStr, endStr string) bool {
	start, ok1 := parseHHMMMinutes(startStr)
	end, ok2 := parseHHMMMinutes(endStr)
	if !ok1 || !ok2 {
		return true
	}
	cur := now.Hour()*60 + now.Minute()
	if start == end {
		return true
	}
	if start < end {
		return cur >= start && cur < end
	}
	// Overnight window (e.g., 23:00 - 06:00).
	return cur >= start || cur < end
}

func (a *App) wakeGlossaryCurate() {
	root := a.root()
	if root.curateWakeCh == nil {
		return
	}
	select {
	case root.curateWakeCh <- struct{}{}:
	default:
	}
}

func (a *App) recordCurateSkip(now time.Time, reason string) {
	root := a.root()
	root.curateMu.Lock()
	changed := root.curateLastSkip != reason
	root.curateLastSkip = reason
	root.curateLastSkipAt = now
	root.curateMu.Unlock()
	if changed && reason != "" {
		slog.Info("glossary.curate.skip", "reason", reason)
	}
}

func computeNextCurateRunAt(now time.Time, cfg GlossaryCurateConfig, state store.GlossaryCurateState) string {
	if !cfg.Enabled || cfg.Frequency == "manual" || cfg.DailyCallLimit <= 0 {
		return ""
	}
	loc := now.Location()
	var next time.Time
	switch cfg.Frequency {
	case "daily":
		if state.LastRunAt > 0 && time.UnixMilli(state.LastRunAt).In(loc).Format("2006-01-02") == now.In(loc).Format("2006-01-02") {
			localNow := now.In(loc)
			next = time.Date(localNow.Year(), localNow.Month(), localNow.Day()+1, 0, 0, 0, 0, loc)
		} else {
			next = now.Add(curateLoopInterval)
		}
	case "interval":
		hours := cfg.IntervalHours
		if hours < 1 {
			hours = 24
		}
		if state.LastRunAt > 0 {
			candidate := time.UnixMilli(state.LastRunAt).Add(time.Duration(hours) * time.Hour)
			if candidate.After(now) {
				next = candidate
			} else {
				next = now.Add(curateLoopInterval)
			}
		} else {
			next = now.Add(curateLoopInterval)
		}
	default:
		return ""
	}
	if cfg.ScheduleMode == "window" {
		if !inScheduleWindow(next, cfg.WindowStart, cfg.WindowEnd) {
			if startMin, ok := parseHHMMMinutes(cfg.WindowStart); ok {
				ln := next.In(loc)
				winToday := time.Date(ln.Year(), ln.Month(), ln.Day(), startMin/60, startMin%60, 0, 0, loc)
				if !winToday.After(next) {
					winToday = winToday.Add(24 * time.Hour)
				}
				next = winToday
			}
		}
	}
	return next.UTC().Format(time.RFC3339)
}

func (a *App) curateScheduleSnapshot(now time.Time, state store.GlossaryCurateState) map[string]any {
	root := a.root()
	cfg := root.effectiveGlossaryCurateConfig()
	root.curateMu.Lock()
	reason := root.curateLastSkip
	skipAt := root.curateLastSkipAt
	root.curateMu.Unlock()

	out := map[string]any{}
	if nextAt := computeNextCurateRunAt(now, cfg, state); nextAt != "" {
		out["next_run_at"] = nextAt
	}
	if reason != "" {
		out["last_skip_reason"] = reason
	}
	if !skipAt.IsZero() {
		out["last_skip_at"] = skipAt.UTC().Format(time.RFC3339)
	}
	return out
}

func (a *App) shouldAutoCurateNow(now time.Time) (bool, string) {
	root := a.root()
	cfg := root.effectiveGlossaryCurateConfig()
	if !cfg.Enabled {
		return false, "disabled"
	}
	if cfg.Frequency == "manual" {
		return false, "manual_only"
	}
	if cfg.DailyCallLimit <= 0 {
		return false, "daily_limit_reached"
	}
	if cfg.ScheduleMode == "idle" && root.activeRequestCount() > 0 {
		return false, "busy"
	}
	if cfg.ScheduleMode == "window" && !inScheduleWindow(now, cfg.WindowStart, cfg.WindowEnd) {
		return false, "outside_window"
	}
	st, exists := root.existingTranslationStore()
	if !exists {
		return false, "no_new_cloud_cache"
	}
	if st == nil {
		return false, "storage_unavailable"
	}
	state, err := st.GetGlossaryCurateState()
	if err != nil {
		return false, "storage_unavailable"
	}
	today := now.Format("2006-01-02")
	if state.DailyDay == today && state.DailyCalls >= cfg.DailyCallLimit {
		return false, "daily_limit_reached"
	}
	switch cfg.Frequency {
	case "daily":
		if state.LastRunAt > 0 && time.UnixMilli(state.LastRunAt).In(now.Location()).Format("2006-01-02") == today {
			return false, "not_due"
		}
	case "interval":
		hours := cfg.IntervalHours
		if hours < 1 {
			hours = 24
		}
		if state.LastRunAt > 0 && now.Sub(time.UnixMilli(state.LastRunAt)) < time.Duration(hours)*time.Hour {
			return false, "not_due"
		}
	default:
		return false, "manual_only"
	}
	// Quick read-only check: don't even spawn an operation if no new cloud cache exists.
	root.mu.Lock()
	targetLang := root.config.DefaultTargetLang
	root.mu.Unlock()
	if targetLang == "" {
		targetLang = "zh-CN"
	}
	cursor, err := st.GetGlossaryCursor()
	if err != nil {
		return false, "storage_unavailable"
	}
	samples, _, err := st.ReadNewCacheSamplesPage(context.Background(), cursor, targetLang, 1, true)
	if err != nil || len(samples) == 0 {
		return false, "no_new_cloud_cache"
	}
	return true, ""
}

func (a *App) glossaryCurateLoop() {
	ticker := time.NewTicker(curateLoopInterval)
	defer ticker.Stop()
	evaluate := func(now time.Time) {
		ok, reason := a.shouldAutoCurateNow(now)
		if !ok {
			a.recordCurateSkip(now, reason)
			return
		}
		a.recordCurateSkip(now, "")
		_, _ = a.triggerGlossaryCurateOperation("")
	}
	for {
		select {
		case <-a.closed:
			return
		case now := <-ticker.C:
			evaluate(now)
		case <-a.curateWakeCh:
			evaluate(time.Now())
		}
	}
}
