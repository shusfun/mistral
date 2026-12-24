package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/store"
)

const (
	curateSemaphorePriority = 10 // strictly lower priority than translation segments (0..3)
	curateBatchSize         = 40
	curateMaxCallsDefault   = 20
	curateMaxCallsLimit     = 500
	curateMaxSamplesPerRun  = 600
	curateLoopInterval      = 5 * time.Minute
	curateDefaultConfMin    = 0.85
)

type GlossaryCurateConfig struct {
	Enabled        bool    `json:"enabled"`
	ChannelID      string  `json:"channel_id,omitempty"`
	Model          string  `json:"model,omitempty"`
	Frequency      string  `json:"frequency"`      // "daily" | "interval" | "manual"
	IntervalHours  int     `json:"interval_hours"` // 1..168
	ScheduleMode   string  `json:"schedule_mode"`  // "idle" | "window"
	WindowStart    string  `json:"window_start"`   // "HH:MM"
	WindowEnd      string  `json:"window_end"`     // "HH:MM"
	DailyCallLimit int     `json:"daily_call_limit"`
	AutoAdoptMode  string  `json:"auto_adopt_mode"` // "high_confidence" | "all_pending"
	ConfidenceMin  float64 `json:"confidence_min"`
}

type CurateModelOption struct {
	ChannelID    string `json:"channel_id"`
	ChannelLabel string `json:"channel_label"`
	Model        string `json:"model"`
	Label        string `json:"label"`
	IsDefault    bool   `json:"is_default,omitempty"`
}

type CurateRunResult struct {
	BatchID       string `json:"batch_id,omitempty"`
	AddedCount    int    `json:"added_count"`
	UpdatedCount  int    `json:"updated_count"`
	PendingCount  int    `json:"pending_count"`
	CallsUsed     int    `json:"calls_used"`
	Candidates    int    `json:"candidates"`
	SkippedReason string `json:"skipped_reason,omitempty"`
	Error         string `json:"error,omitempty"`
}

type curateCandidate struct {
	EN       string
	ENNorm   string
	Count    int
	Examples []string
}

var curateWindowRe = regexp.MustCompile(`^([01]\d|2[0-3]):([0-5]\d)$`)

var curateStopwords = map[string]bool{
	"the": true, "and": true, "for": true, "with": true, "that": true, "this": true,
	"from": true, "have": true, "has": true, "had": true, "will": true, "would": true,
	"could": true, "should": true, "about": true, "into": true, "your": true, "their": true,
	"there": true, "which": true, "when": true, "where": true, "what": true, "more": true,
	"some": true, "such": true, "only": true, "also": true, "very": true, "just": true,
	"like": true, "over": true, "after": true, "before": true, "between": true, "through": true,
	"during": true, "without": true, "under": true, "again": true, "further": true, "then": true,
	"once": true, "here": true, "both": true, "each": true, "most": true, "other": true,
	"than": true, "been": true, "being": true, "were": true, "they": true, "them": true,
	"does": true, "done": true, "make": true, "made": true, "using": true, "used": true,
	"uses": true, "use": true, "can": true, "may": true, "might": true, "must": true,
	"shall": true, "not": true, "are": true, "was": true, "all": true, "any": true,
	"but": true, "out": true, "now": true, "get": true, "got": true, "let": true,
	"set": true, "its": true, "our": true, "you": true, "his": true, "her": true,
	"she": true, "him": true, "who": true, "whom": true, "whose": true, "how": true,
	"why": true, "while": true, "until": true, "since": true, "still": true, "same": true,
	"even": true, "every": true, "much": true, "many": true, "well": true, "need": true,
	"needs": true, "want": true, "wants": true, "take": true, "takes": true, "taken": true,
	"give": true, "given": true, "work": true, "works": true, "working": true, "next": true,
	"last": true, "first": true, "second": true, "new": true, "old": true, "good": true,
	"best": true, "high": true, "low": true, "long": true, "short": true, "time": true,
	"times": true, "year": true, "years": true, "days": true, "today": true,
	"another": true, "because": true, "always": true, "never": true, "often": true,
	"already": true, "whether": true, "rather": true,
	"though": true, "although": true, "either": true, "neither": true, "these": true,
	"those": true, "please": true, "hello": true, "world": true, "check": true,
	"runs": true, "cleanly": true, "daily": true, "quickly": true, "keep": true,
}

func defaultGlossaryCurateConfig() GlossaryCurateConfig {
	return GlossaryCurateConfig{
		Enabled:        true,
		Frequency:      "daily",
		IntervalHours:  24,
		ScheduleMode:   "idle",
		WindowStart:    "02:00",
		WindowEnd:      "06:00",
		DailyCallLimit: curateMaxCallsDefault,
		AutoAdoptMode:  "high_confidence",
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
	if in.DailyCallLimit >= 0 {
		cfg.DailyCallLimit = in.DailyCallLimit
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
	case "high_confidence", "all_pending":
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

func isValidCandidateWord(w string) bool {
	if len(w) < 4 || len(w) > 32 {
		return false
	}
	if curateStopwords[w] {
		return false
	}
	for i := 0; i < len(w); i++ {
		if w[i] < 'a' || w[i] > 'z' {
			return false
		}
	}
	return true
}

func extractCurateCandidates(samples []store.CacheSample, protectedTerms []string, skipNorms map[string]bool) []curateCandidate {
	protectedSet := make(map[string]bool)
	if r, err := LoadTranslationRules(); err == nil {
		for _, t := range r.ProtectedTerms {
			protectedSet[store.NormalizeGlossaryTerm(t)] = true
		}
	}
	for _, t := range protectedTerms {
		protectedSet[store.NormalizeGlossaryTerm(t)] = true
	}

	type acc struct {
		en       string
		count    int
		examples []string
		exSeen   map[string]bool
	}
	stats := make(map[string]*acc)
	addCand := func(en, norm, sentence string) {
		if skipNorms[norm] || protectedSet[norm] {
			return
		}
		if len(norm) > store.MaxGlossaryTermRunes {
			return
		}
		a := stats[norm]
		if a == nil {
			a = &acc{en: en, exSeen: make(map[string]bool)}
			stats[norm] = a
		}
		a.count++
		if len(a.examples) < store.MaxGlossaryExamples {
			ex := truncateRunes(strings.Join(strings.Fields(sentence), " "), store.MaxGlossaryExampleRunes)
			if ex != "" && !a.exSeen[ex] {
				a.exSeen[ex] = true
				a.examples = append(a.examples, ex)
			}
		}
	}

	for _, s := range samples {
		src := s.Source
		// Strip inline placeholders/URLs and code identifiers before candidate mining.
		if _, err := LoadTranslationRules(); err == nil && placeholderRe != nil {
			src = placeholderRe.ReplaceAllString(src, " ")
		}
		src = identifierRe.ReplaceAllString(src, " ")
		words := tokenizeWords(src)
		seenInSeg := make(map[string]bool)
		for i, w := range words {
			if isValidCandidateWord(w.lower) {
				if !seenInSeg[w.lower] {
					seenInSeg[w.lower] = true
					addCand(w.lower, w.lower, s.Source)
				}
			}
			// 2-3 word phrases (only if edge words are meaningful and no sentence break).
			for pLen := 2; pLen <= 3 && i+pLen <= len(words); pLen++ {
				first := words[i].lower
				last := words[i+pLen-1].lower
				if !isValidCandidateWord(first) || !isValidCandidateWord(last) {
					continue
				}
				broken := false
				parts := make([]string, pLen)
				for k := 0; k < pLen; k++ {
					parts[k] = words[i+k].lower
					if k > 0 {
						gap := src[words[i+k-1].end:words[i+k].start]
						if strings.ContainsAny(gap, ".,;:!?()[]{}\n\r") {
							broken = true
							break
						}
					}
				}
				if broken {
					continue
				}
				phrase := strings.Join(parts, " ")
				if !seenInSeg[phrase] {
					seenInSeg[phrase] = true
					addCand(phrase, phrase, s.Source)
				}
			}
		}
	}

	out := make([]curateCandidate, 0, len(stats))
	for norm, a := range stats {
		if a.count < 2 {
			continue
		}
		out = append(out, curateCandidate{
			EN:       a.en,
			ENNorm:   norm,
			Count:    a.count,
			Examples: a.examples,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		if len(out[i].ENNorm) != len(out[j].ENNorm) {
			return len(out[i].ENNorm) > len(out[j].ENNorm)
		}
		return out[i].ENNorm < out[j].ENNorm
	})
	return out
}

func buildCuratePrompt(targetLang string, batch []curateCandidate) string {
	lang := ResolveTargetLanguageRule(targetLang)
	type itemPayload struct {
		EN       string   `json:"en"`
		Count    int      `json:"count"`
		Examples []string `json:"examples"`
	}
	items := make([]itemPayload, len(batch))
	for i, c := range batch {
		items[i] = itemPayload{
			EN:       c.EN,
			Count:    c.Count,
			Examples: c.Examples,
		}
	}
	encoded, _ := json.Marshal(items)
	return fmt.Sprintf(
		"你是软件工程术语整理助手。请从下面的英文候选词及例句中，为目标语言「%s」给出准确、简洁、一致的术语译名或判断是否保留原文。\n只返回严格的 JSON 数组，不要输出任何额外说明或代码块标记。每项格式：\n{\"en\":\"原词\",\"translation\":\"中文译名\",\"keep_original\":false,\"confidence\":0.0到1.0,\"inconsistent_translations\":[\"若观察到不一致译法可列出\"]}\n若某个词应当保留英文原文，设 keep_original=true 且 translation=\"\"。\n候选词：\n%s",
		lang.PromptName,
		string(encoded),
	)
}

func parseCurateJSON(raw string) ([]store.CurateItemDecision, error) {
	cleaned := stripCodeFences(strings.TrimSpace(raw))
	if cleaned == "" || !strings.HasPrefix(cleaned, "[") {
		return nil, errors.New("glossary_curate_invalid_json")
	}
	var parsed []struct {
		EN           string   `json:"en"`
		Translation  string   `json:"translation"`
		KeepOriginal bool     `json:"keep_original"`
		Confidence   *float64 `json:"confidence"`
		Inconsistent []string `json:"inconsistent_translations"`
	}
	if err := json.Unmarshal([]byte(cleaned), &parsed); err != nil {
		return nil, errors.New("glossary_curate_invalid_json")
	}
	out := make([]store.CurateItemDecision, 0, len(parsed))
	for _, it := range parsed {
		en := strings.TrimSpace(it.EN)
		if en == "" {
			continue
		}
		if !it.KeepOriginal && strings.TrimSpace(it.Translation) == "" {
			continue
		}
		conf := 0.5
		if it.Confidence != nil {
			conf = *it.Confidence
		}
		if conf < 0 || conf > 1 {
			return nil, errors.New("glossary_curate_invalid_json")
		}
		out = append(out, store.CurateItemDecision{
			EN:           en,
			Translation:  strings.TrimSpace(it.Translation),
			KeepOriginal: it.KeepOriginal,
			Confidence:   conf,
			Inconsistent: it.Inconsistent,
		})
	}
	return out, nil
}

func (a *App) triggerGlossaryCurateOperation(trace string) (Operation, bool) {
	root := a.root()
	root.curateMu.Lock()
	if root.curateRunning {
		root.curateMu.Unlock()
		return Operation{}, false
	}
	root.curateRunning = true
	root.curateMu.Unlock()
	root.markLiveDirtyUrgent()

	op := root.operation("glossary_curate", trace, func(ctx context.Context, opID string) error {
		defer func() {
			root.curateMu.Lock()
			root.curateRunning = false
			root.curateMu.Unlock()
			root.markLiveDirtyUrgent()
		}()
		res := root.runGlossaryCurateSync(ctx, opID)
		summary := formatCurateSummary(res)
		root.changeOp(opID, func(o *Operation) {
			o.Detail = summary
			if res.SkippedReason != "" {
				o.Step = res.SkippedReason
			} else if res.Error != "" {
				o.Step = "failed"
			} else {
				o.Step = "ready"
			}
		})
		if res.Error != "" {
			return errors.New(res.Error)
		}
		return nil
	})
	return op, true
}

func formatCurateSummary(res CurateRunResult) string {
	switch res.SkippedReason {
	case "no_new_cache":
		return "无新缓存，无需整理"
	case "daily_limit_reached":
		return "已达每日调用上限，已跳过"
	case "curate_model_unavailable":
		return "整理模型不可用，已跳过"
	case "no_candidates":
		return "未发现新的高频候选术语"
	}
	return fmt.Sprintf("新增 %d 条、待确认 %d 条、用掉 %d 次调用", res.AddedCount+res.UpdatedCount, res.PendingCount, res.CallsUsed)
}

func (a *App) runGlossaryCurateSync(ctx context.Context, opID string) CurateRunResult {
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}
	cfg := root.effectiveGlossaryCurateConfig()
	root.mu.Lock()
	targetLang := root.config.DefaultTargetLang
	protectedTerms := append([]string(nil), root.config.ProtectedTerms...)
	root.mu.Unlock()
	if strings.TrimSpace(targetLang) == "" {
		targetLang = "zh-CN"
	}
	today := time.Now().Format("2006-01-02")

	state, err := st.GetGlossaryCurateState()
	if err != nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}

	// Check new cache entries FIRST so idle runs perform zero API calls and zero writes.
	samples, maxCreatedAt, err := st.ReadNewCacheSamples(state.LastCacheCreatedAt, targetLang, curateMaxSamplesPerRun)
	if err != nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}
	if len(samples) == 0 {
		return CurateRunResult{SkippedReason: "no_new_cache"}
	}

	// Check daily call limit.
	usedToday := 0
	if state.DailyDay == today {
		usedToday = state.DailyCalls
	}
	remaining := cfg.DailyCallLimit - usedToday
	if remaining <= 0 {
		_, _ = st.RecordGlossaryBatchMeta(opID, targetLang, "skipped", "daily_limit_reached", 0, today, 0)
		return CurateRunResult{SkippedReason: "daily_limit_reached"}
	}

	// Resolve manual and rejected entries to skip.
	skipNorms := make(map[string]bool)
	if existing, _, lErr := st.ListGlossary(store.GlossaryFilter{TargetLang: targetLang, Source: "manual"}); lErr == nil {
		for _, e := range existing {
			skipNorms[e.ENNorm] = true
		}
	}
	if rejected, _, lErr := st.ListGlossary(store.GlossaryFilter{TargetLang: targetLang, Source: "rejected"}); lErr == nil {
		for _, e := range rejected {
			skipNorms[e.ENNorm] = true
		}
	}

	candidates := extractCurateCandidates(samples, protectedTerms, skipNorms)
	if len(candidates) == 0 {
		_, _ = st.RecordGlossaryBatchMeta(opID, targetLang, "skipped", "no_candidates", 0, today, maxCreatedAt)
		return CurateRunResult{SkippedReason: "no_candidates"}
	}

	// Resolve selected curate model; NEVER fall back to another model if unavailable.
	ch, modelID, err := root.resolveCurateTarget(cfg)
	if err != nil {
		_, _ = st.RecordGlossaryBatchMeta(opID, targetLang, "skipped", "curate_model_unavailable", 0, today, 0)
		return CurateRunResult{SkippedReason: "curate_model_unavailable"}
	}

	totalBatches := (len(candidates) + curateBatchSize - 1) / curateBatchSize
	if totalBatches > remaining {
		totalBatches = remaining
	}
	root.changeOp(opID, func(o *Operation) {
		o.Step = "curating"
		o.Progress = 0
		o.Total = int64(totalBatches)
	})

	curateClient := statsClient{Key: "glossary_curate", Type: "glossary_curate", ID: "glossary_curate"}
	stats := root.ensureStats()

	var allDecisions []store.CurateItemDecision
	candByNorm := make(map[string]curateCandidate, len(candidates))
	for _, c := range candidates {
		candByNorm[c.ENNorm] = c
	}

	callsUsed := 0
	var lastErr string
	for bIdx := 0; bIdx < totalBatches; bIdx++ {
		if ctx.Err() != nil {
			lastErr = "cancelled"
			break
		}
		start := bIdx * curateBatchSize
		end := start + curateBatchSize
		if end > len(candidates) {
			end = len(candidates)
		}
		batch := candidates[start:end]
		prompt := buildCuratePrompt(targetLang, batch)

		// Acquire channel semaphore at strictly lowest priority so translation is never blocked.
		chSem := root.ensureChannelLimiter(ch.ID).sem
		waiter := chSem.reserve(curateSemaphorePriority)
		if waitErr := chSem.wait(ctx, waiter); waitErr != nil {
			lastErr = "cancelled"
			break
		}
		callStarted := time.Now()
		res, _, _, callErr := root.callLLMChannelWithPromptOpts(ctx, ch, modelID, TranslationPrompt{User: prompt}, prompt, targetLang, "", true, true)
		chSem.release()
		callsUsed++

		if callErr != nil {
			stats.recordFailure(time.Now(), curateClient, ch.ID, modelID, callErr.Error())
			lastErr = callErr.Error()
			slog.Warn("glossary.curate_call_failed", "channel", ch.ID, "model", modelID, "error", callErr)
			break
		}
		stats.recordSuccess(time.Now(), curateClient, ch.ID, modelID, prompt, time.Since(callStarted).Milliseconds(), false)
		_ = st.RecordUsage(store.UsageAttempt{
			Channel:          "cloud",
			ModelKey:         modelID,
			PromptTokens:     res.promptTokens,
			CompletionTokens: res.completionTokens,
			Chars:            int64(utf8.RuneCountInString(prompt)),
			Estimated:        res.estimated,
		})

		parsed, pErr := parseCurateJSON(res.text)
		if pErr != nil {
			lastErr = pErr.Error()
			slog.Warn("glossary.curate_json_invalid", "channel", ch.ID, "model", modelID)
			continue
		}
		for i := range parsed {
			norm := store.NormalizeGlossaryTerm(parsed[i].EN)
			if cand, ok := candByNorm[norm]; ok {
				parsed[i].Examples = cand.Examples
			}
		}
		allDecisions = append(allDecisions, parsed...)
		root.changeOp(opID, func(o *Operation) {
			o.Progress = int64(bIdx + 1)
			o.Total = int64(totalBatches)
		})
	}

	if len(allDecisions) == 0 {
		status := "failed"
		if lastErr == "" {
			status = "done"
		}
		batchID, _ := st.RecordGlossaryBatchMeta(opID, targetLang, status, lastErr, callsUsed, today, 0)
		return CurateRunResult{
			BatchID:    batchID,
			CallsUsed:  callsUsed,
			Candidates: len(candidates),
			Error:      lastErr,
		}
	}

	applied, err := st.ApplyCurateBatch(ctx, store.CurateBatchInput{
		OperationID:   opID,
		TargetLang:    targetLang,
		Items:         allDecisions,
		AutoAdoptMode: cfg.AutoAdoptMode,
		ConfidenceMin: cfg.ConfidenceMin,
		CallsUsed:     callsUsed,
		CursorMS:      maxCreatedAt,
		Day:           today,
	})
	if err != nil {
		return CurateRunResult{CallsUsed: callsUsed, Error: "storage_unavailable"}
	}
	root.invalidateGlossaryCache()
	return CurateRunResult{
		BatchID:      applied.BatchID,
		AddedCount:   applied.AddedCount,
		UpdatedCount: applied.UpdatedCount,
		PendingCount: applied.PendingCount,
		CallsUsed:    callsUsed,
		Candidates:   len(candidates),
	}
}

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

func (a *App) shouldAutoCurateNow(now time.Time) bool {
	root := a.root()
	cfg := root.effectiveGlossaryCurateConfig()
	if !cfg.Enabled || cfg.Frequency == "manual" || cfg.DailyCallLimit <= 0 {
		return false
	}
	if cfg.ScheduleMode == "idle" && root.activeRequestCount() > 0 {
		return false
	}
	if cfg.ScheduleMode == "window" && !inScheduleWindow(now, cfg.WindowStart, cfg.WindowEnd) {
		return false
	}
	st := root.ensureTranslationStore()
	if st == nil {
		return false
	}
	state, err := st.GetGlossaryCurateState()
	if err != nil {
		return false
	}
	switch cfg.Frequency {
	case "daily":
		if state.LastRunAt > 0 && time.UnixMilli(state.LastRunAt).In(now.Location()).Format("2006-01-02") == now.Format("2006-01-02") {
			return false
		}
	case "interval":
		hours := cfg.IntervalHours
		if hours < 1 {
			hours = 24
		}
		if state.LastRunAt > 0 && now.Sub(time.UnixMilli(state.LastRunAt)) < time.Duration(hours)*time.Hour {
			return false
		}
	default:
		return false
	}
	// Quick read-only check: don't even spawn an operation if no new cache exists.
	root.mu.Lock()
	targetLang := root.config.DefaultTargetLang
	root.mu.Unlock()
	if targetLang == "" {
		targetLang = "zh-CN"
	}
	samples, _, err := st.ReadNewCacheSamples(state.LastCacheCreatedAt, targetLang, 1)
	if err != nil || len(samples) == 0 {
		return false
	}
	return true
}

func (a *App) glossaryCurateLoop() {
	ticker := time.NewTicker(curateLoopInterval)
	defer ticker.Stop()
	for {
		select {
		case <-a.closed:
			return
		case now := <-ticker.C:
			if a.shouldAutoCurateNow(now) {
				_, _ = a.triggerGlossaryCurateOperation("")
			}
		}
	}
}
