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

	"github.com/shusfun/mistral/internal/store"
)

const (
	curateSemaphorePriority       = 10 // strictly lower priority than translation segments (0..3)
	curateBatchSize               = 40
	curatePendingReviewBatchSize  = 30
	curateManualMaxBatches        = 25
	curateMaxCallsDefault         = 20
	curateMaxCallsLimit           = 500
	curateMaxSamplesPerRun        = 600
	curateLoopInterval            = 5 * time.Minute
	curateDefaultConfMin          = 0.85
)

type CurateRunOptions struct {
	Manual        bool
	ReviewPending bool
}

type GlossaryCurateConfig struct {
	Enabled           bool    `json:"enabled"`
	ChannelID         string  `json:"channel_id,omitempty"`
	Model             string  `json:"model,omitempty"`
	Frequency         string  `json:"frequency"`      // "daily" | "interval" | "manual"
	IntervalHours     int     `json:"interval_hours"` // 1..168
	ScheduleMode      string  `json:"schedule_mode"`  // "idle" | "window"
	WindowStart       string  `json:"window_start"`   // "HH:MM"
	WindowEnd         string  `json:"window_end"`     // "HH:MM"
	DailyCallLimit    int     `json:"daily_call_limit"`
	DailyCallLimitSet bool    `json:"daily_call_limit_set,omitempty"`
	AutoAdoptMode     string  `json:"auto_adopt_mode"` // "auto" | "high_confidence" | "all_pending"
	ConfidenceMin     float64 `json:"confidence_min"`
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
	RejectedCount int    `json:"rejected_count,omitempty"`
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

var (
	curateWindowRe        = regexp.MustCompile(`^([01]\d|2[0-3]):([0-5]\d)$`)
	qyInlinePlaceholderRe = regexp.MustCompile(`__QY\d+__`)
	exSpaceBeforePunctRe  = regexp.MustCompile(`\s+([,.:;?!)\]}])`)
	exSpaceAfterOpenRe    = regexp.MustCompile(`([(\[{])\s+`)
)

func cleanGlossaryExample(raw string) string {
	s := qyInlinePlaceholderRe.ReplaceAllString(raw, " ")
	s = strings.Join(strings.Fields(s), " ")
	s = exSpaceBeforePunctRe.ReplaceAllString(s, "$1")
	s = exSpaceAfterOpenRe.ReplaceAllString(s, "$1")
	return truncateRunes(s, store.MaxGlossaryExampleRunes)
}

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
	// Everyday verbs, adjectives, nouns, and time expressions (ADR 0021).
	"told": true, "hide": true, "hour": true, "hours": true, "ago": true,
	"apple": true, "tree": true, "trees": true, "mountain": true, "road": true,
	"fresh": true, "bread": true, "post": true, "office": true, "wild": true,
	"flower": true, "flowers": true, "concert": true, "hall": true, "link": true,
	"said": true, "show": true, "open": true, "close": true, "back": true,
	"home": true, "page": true, "click": true, "send": true, "read": true,
	"write": true, "move": true, "call": true, "line": true, "part": true,
	"case": true, "point": true, "group": true, "number": true, "system": true,
	"change": true, "start": true, "stop": true, "help": true, "note": true,
	"list": true, "item": true, "items": true, "file": true, "files": true,
	"text": true, "word": true, "words": true, "user": true, "users": true,
	"name": true, "data": true, "info": true, "test": true, "code": true,
	"view": true, "edit": true, "save": true, "copy": true, "paste": true,
	"find": true, "look": true, "come": true, "went": true, "know": true,
	"think": true, "feel": true, "seem": true, "turn": true, "left": true,
	"right": true, "full": true, "empty": true, "true": true, "false": true,
	"yes": true, "minute": true, "minutes": true, "week": true, "weeks": true,
	"month": true, "months": true, "near": true, "down": true, "away": true,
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
			ex := cleanGlossaryExample(sentence)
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
		"你是软件工程术语整理助手。请从下面的英文候选词及例句中，为目标语言「%s」仅筛选真正具有固定译名或原样保留价值的软件工程、架构、产品或专业领域术语，给出准确、简洁、一致的术语译名或判断是否保留原文。\n严格标准：非专有术语一律不输出或标记 \"reject\":true；严禁收录日常通用英语词或短语（如 writing、subject、nothing、reached、passive、sharing、restart、timings、told、hide、fresh bread、apple trees、concert hall）、时间表达（如 hour ago）、测试例句短语、普通人名或地名。\n只返回严格的 JSON 数组，不要输出任何额外说明或代码块标记。每项格式：\n{\"en\":\"原词\",\"translation\":\"中文译名\",\"keep_original\":false,\"confidence\":0.0到1.0,\"reject\":false,\"inconsistent_translations\":[\"若观察到不一致译法可列出\"]}\n若某个专业术语应当保留英文原文，设 keep_original=true 且 translation=\"\"。\n候选词：\n%s",
		lang.PromptName,
		string(encoded),
	)
}

func buildPendingReviewPrompt(targetLang string, batch []store.GlossaryEntry) string {
	lang := ResolveTargetLanguageRule(targetLang)
	type reviewItem struct {
		ID           int64    `json:"id"`
		EN           string   `json:"en"`
		Translation  string   `json:"translation"`
		KeepOriginal bool     `json:"keep_original"`
		Examples     []string `json:"examples,omitempty"`
	}
	items := make([]reviewItem, len(batch))
	for i, e := range batch {
		items[i] = reviewItem{
			ID:           e.ID,
			EN:           e.EN,
			Translation:  e.Translation,
			KeepOriginal: e.KeepOriginal,
			Examples:     e.Examples,
		}
	}
	encoded, _ := json.Marshal(items)
	return fmt.Sprintf(
		"你是软件工程术语审核助手。请严格审核以下待确认词条（目标语言「%s」）：\n1. 只对真正有固定译名或原样保留价值的软件工程、产品或专业领域术语返回：\n{\"id\":词条id,\"action\":\"adopt\",\"translation\":\"准确简洁的译名\",\"keep_original\":false,\"confidence\":0.9}\n（若专业术语应保留英文原文，设 \"keep_original\":true 且 \"translation\":\"\"）。\n2. 对日常通用英文词或非专有术语（如 writing、subject、nothing、reached、passive、sharing、restart、timings 等）一律返回：\n{\"id\":词条id,\"action\":\"reject\"}\n只返回严格的 JSON 数组，不要输出任何额外说明或代码块标记。\n待确认词条：\n%s",
		lang.PromptName,
		string(encoded),
	)
}

func parsePendingReviewJSON(raw string, validIDs map[int64]bool) ([]store.PendingReviewAdoptItem, []int64, error) {
	cleaned := stripCodeFences(strings.TrimSpace(raw))
	if cleaned == "" {
		return nil, nil, errors.New("glossary_curate_invalid_json")
	}
	if !strings.HasPrefix(cleaned, "[") {
		extracted, ok := extractSingleTopLevelJSONArray(cleaned)
		if !ok {
			return nil, nil, errors.New("glossary_curate_invalid_json")
		}
		cleaned = extracted
	}
	var parsed []struct {
		ID           int64    `json:"id"`
		Action       string   `json:"action"`
		Translation  string   `json:"translation"`
		KeepOriginal bool     `json:"keep_original"`
		Confidence   *float64 `json:"confidence"`
	}
	if err := json.Unmarshal([]byte(cleaned), &parsed); err != nil {
		return nil, nil, errors.New("glossary_curate_invalid_json")
	}
	var adopt []store.PendingReviewAdoptItem
	var rejectIDs []int64
	seen := make(map[int64]bool, len(parsed))
	for _, it := range parsed {
		if !validIDs[it.ID] || seen[it.ID] {
			continue
		}
		action := strings.ToLower(strings.TrimSpace(it.Action))
		switch action {
		case "adopt":
			conf := 0.9
			if it.Confidence != nil {
				conf = *it.Confidence
			}
			if conf < 0 || conf > 1 {
				return nil, nil, errors.New("glossary_curate_invalid_json")
			}
			trans := strings.TrimSpace(it.Translation)
			if it.KeepOriginal {
				trans = ""
			}
			seen[it.ID] = true
			adopt = append(adopt, store.PendingReviewAdoptItem{
				ID:           it.ID,
				Translation:  trans,
				KeepOriginal: it.KeepOriginal,
				Confidence:   conf,
			})
		case "reject":
			seen[it.ID] = true
			rejectIDs = append(rejectIDs, it.ID)
		}
	}
	return adopt, rejectIDs, nil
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
		Reject       bool     `json:"reject"`
		Confidence   *float64 `json:"confidence"`
		Inconsistent []string `json:"inconsistent_translations"`
	}
	if err := json.Unmarshal([]byte(cleaned), &parsed); err != nil {
		return nil, errors.New("glossary_curate_invalid_json")
	}
	out := make([]store.CurateItemDecision, 0, len(parsed))
	for _, it := range parsed {
		if it.Reject {
			continue
		}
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
	return a.triggerGlossaryCurateOperationOpts(trace, CurateRunOptions{})
}

func (a *App) triggerGlossaryCurateOperationOpts(trace string, opts CurateRunOptions) (Operation, bool) {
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
		res := root.runGlossaryCurateSyncOpts(ctx, opID, opts)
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
	case "no_pending":
		return "没有待确认术语，无需审核"
	}
	if res.RejectedCount > 0 {
		return fmt.Sprintf("已自动采纳 %d 条、驳回杂词 %d 条、用掉 %d 次调用", res.AddedCount+res.UpdatedCount, res.RejectedCount, res.CallsUsed)
	}
	return fmt.Sprintf("新增 %d 条、待确认 %d 条、用掉 %d 次调用", res.AddedCount+res.UpdatedCount, res.PendingCount, res.CallsUsed)
}

func (a *App) runGlossaryCurateSync(ctx context.Context, opID string) CurateRunResult {
	return a.runGlossaryCurateSyncOpts(ctx, opID, CurateRunOptions{})
}

func (a *App) runGlossaryCurateSyncOpts(ctx context.Context, opID string, opts CurateRunOptions) CurateRunResult {
	if opts.ReviewPending {
		return a.runPendingReviewSync(ctx, opID)
	}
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

	// Check new cloud-only cache entries FIRST using composite cursor so idle runs perform zero API calls and zero writes.
	cursor, err := st.GetGlossaryCursor()
	if err != nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}
	samples, nextCursor, err := st.ReadNewCacheSamplesPage(ctx, cursor, targetLang, curateMaxSamplesPerRun, true)
	if err != nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}
	if len(samples) == 0 {
		if opts.Manual {
			return root.runPendingReviewSync(ctx, opID)
		}
		return CurateRunResult{SkippedReason: "no_new_cache"}
	}

	// Check daily call limit for scheduled background runs; manual runs bypass daily limit with a per-run batch cap.
	maxBatches := curateManualMaxBatches
	if !opts.Manual {
		usedToday := 0
		if state.DailyDay == today {
			usedToday = state.DailyCalls
		}
		remaining := cfg.DailyCallLimit - usedToday
		if remaining <= 0 {
			_, _ = st.RecordGlossaryBatchMeta(opID, targetLang, "skipped", "daily_limit_reached", 0, today, 0)
			return CurateRunResult{SkippedReason: "daily_limit_reached"}
		}
		maxBatches = remaining
	}

	// Skip ALL existing glossary entries (manual, auto, seed, active, pending, rejected) to avoid re-mining and wasting calls.
	skipNorms := make(map[string]bool)
	if existing, _, lErr := st.ListGlossary(store.GlossaryFilter{TargetLang: targetLang}); lErr == nil {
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
		_, _ = st.RecordGlossaryBatchMeta(opID, targetLang, "skipped", "no_candidates", 0, today, nextCursor.CreatedAt)
		_ = st.SetGlossaryCursor(nextCursor)
		if opts.Manual {
			if pending, _, pErr := st.ListGlossary(store.GlossaryFilter{TargetLang: targetLang, Source: "pending"}); pErr == nil && len(pending) > 0 {
				return root.runPendingReviewSync(ctx, opID)
			}
		}
		return CurateRunResult{SkippedReason: "no_candidates"}
	}

	// Resolve selected curate model; NEVER fall back to another model if unavailable.
	ch, modelID, err := root.resolveCurateTarget(cfg)
	if err != nil {
		_, _ = st.RecordGlossaryBatchMeta(opID, targetLang, "skipped", "curate_model_unavailable", 0, today, 0)
		return CurateRunResult{SkippedReason: "curate_model_unavailable"}
	}

	totalBatches := (len(candidates) + curateBatchSize - 1) / curateBatchSize
	if totalBatches > maxBatches {
		totalBatches = maxBatches
	}
	root.changeOp(opID, func(o *Operation) {
		o.Step = "curating"
		o.Progress = 0
		o.Total = int64(totalBatches)
	})

	curateClient := statsClient{Key: "glossary_curate", Type: "glossary_curate", ID: "glossary_curate"}
	stats := root.ensureStats()
	br := root.ensureBreakers()
	chLim := root.ensureChannelLimiter(ch.ID)

	var allDecisions []store.CurateItemDecision
	candByNorm := make(map[string]curateCandidate, len(candidates))
	for _, c := range candidates {
		candByNorm[c.ENNorm] = c
	}

	callsUsed := 0
	brokeEarly := false
	var lastErr string
	for bIdx := 0; bIdx < totalBatches; bIdx++ {
		if ctx.Err() != nil {
			lastErr = "cancelled"
			brokeEarly = true
			break
		}
		ok, isProbe := br.allow(ch.ID)
		if !ok {
			lastErr = "route_unavailable"
			brokeEarly = true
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
		chSem := chLim.sem
		waiter := chSem.reserve(curateSemaphorePriority)
		if waitErr := chSem.wait(ctx, waiter); waitErr != nil {
			if isProbe {
				br.releaseProbe(ch.ID)
			}
			lastErr = "cancelled"
			brokeEarly = true
			break
		}
		res, _, _, callErr := root.callLLMChannelWithPromptOpts(ctx, ch, modelID, TranslationPrompt{User: prompt}, prompt, targetLang, "", true, true)
		if callErr != nil {
			if isPermanentRouteError(callErr) {
				br.recordPermanentDetail(ch.ID, callErr.Error(), routeErrorDetail(callErr, ch.APIKey))
			} else if isTransientRouteError(callErr) {
				br.recordTransientDetail(ch.ID, callErr.Error(), routeErrorDetail(callErr, ch.APIKey), routeErrorRetryAfter(callErr))
				if isAdaptiveBackoffError(callErr) && chLim.recordBackoff(br.cooldownUntil(ch.ID)) {
					root.notifyEventSubscribers()
				}
			} else if isProbe {
				br.releaseProbe(ch.ID)
			}
			chSem.release()
			callsUsed++
			stats.recordRequest(time.Now(), curateClient, ch.ID, modelID, 1)
			lastErr = callErr.Error()
			brokeEarly = true
			slog.Warn("glossary.curate_call_failed", "channel", ch.ID, "model", modelID, "error", callErr)
			break
		}
		br.recordSuccess(ch.ID)
		chSem.release()
		callsUsed++

		// Decouple curate calls from translation segment/char/window_1m/recent_segments stats.
		stats.recordRequest(time.Now(), curateClient, ch.ID, modelID, 1)
		_ = st.RecordUsage(store.UsageAttempt{
			Channel:          "cloud",
			ModelKey:         modelID,
			PromptTokens:     res.promptTokens,
			CompletionTokens: res.completionTokens,
			Chars:            0,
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

	in := store.CurateBatchInput{
		OperationID:   opID,
		TargetLang:    targetLang,
		Items:         allDecisions,
		AutoAdoptMode: cfg.AutoAdoptMode,
		ConfidenceMin: cfg.ConfidenceMin,
		CallsUsed:     callsUsed,
		Day:           today,
	}
	// Only advance the composite cursor when every planned batch completed cleanly;
	// on early break, keep the cursor intact so unprocessed batches are never skipped.
	if !brokeEarly {
		curCopy := nextCursor
		in.Cursor = &curCopy
		in.CursorMS = nextCursor.CreatedAt
	}
	applied, err := st.ApplyCurateBatch(ctx, in)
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

func (a *App) runPendingReviewSync(ctx context.Context, opID string) CurateRunResult {
	root := a.root()
	st := root.ensureTranslationStore()
	if st == nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}
	cfg := root.effectiveGlossaryCurateConfig()
	root.mu.Lock()
	targetLang := root.config.DefaultTargetLang
	root.mu.Unlock()
	if strings.TrimSpace(targetLang) == "" {
		targetLang = "zh-CN"
	}
	today := time.Now().Format("2006-01-02")

	pending, _, err := st.ListGlossary(store.GlossaryFilter{TargetLang: targetLang, Source: "pending"})
	if err != nil {
		return CurateRunResult{Error: "storage_unavailable"}
	}
	if len(pending) == 0 {
		return CurateRunResult{SkippedReason: "no_pending"}
	}
	sort.Slice(pending, func(i, j int) bool { return pending[i].ID < pending[j].ID })

	ch, modelID, err := root.resolveCurateTarget(cfg)
	if err != nil {
		_, _ = st.RecordGlossaryBatchMeta(opID, targetLang, "skipped", "curate_model_unavailable", 0, today, 0)
		return CurateRunResult{SkippedReason: "curate_model_unavailable"}
	}

	totalBatches := (len(pending) + curatePendingReviewBatchSize - 1) / curatePendingReviewBatchSize
	if totalBatches > curateManualMaxBatches {
		totalBatches = curateManualMaxBatches
	}
	root.changeOp(opID, func(o *Operation) {
		o.Step = "curating"
		o.Progress = 0
		o.Total = int64(totalBatches)
	})

	curateClient := statsClient{Key: "glossary_curate", Type: "glossary_curate", ID: "glossary_curate"}
	stats := root.ensureStats()
	br := root.ensureBreakers()
	chLim := root.ensureChannelLimiter(ch.ID)

	var allAdopt []store.PendingReviewAdoptItem
	var allRejectIDs []int64
	callsUsed := 0
	var lastErr string
	for bIdx := 0; bIdx < totalBatches; bIdx++ {
		if ctx.Err() != nil {
			lastErr = "cancelled"
			break
		}
		ok, isProbe := br.allow(ch.ID)
		if !ok {
			lastErr = "route_unavailable"
			break
		}
		start := bIdx * curatePendingReviewBatchSize
		end := start + curatePendingReviewBatchSize
		if end > len(pending) {
			end = len(pending)
		}
		batch := pending[start:end]
		validIDs := make(map[int64]bool, len(batch))
		for _, e := range batch {
			validIDs[e.ID] = true
		}
		prompt := buildPendingReviewPrompt(targetLang, batch)

		chSem := chLim.sem
		waiter := chSem.reserve(curateSemaphorePriority)
		if waitErr := chSem.wait(ctx, waiter); waitErr != nil {
			if isProbe {
				br.releaseProbe(ch.ID)
			}
			lastErr = "cancelled"
			break
		}
		res, _, _, callErr := root.callLLMChannelWithPromptOpts(ctx, ch, modelID, TranslationPrompt{User: prompt}, prompt, targetLang, "", true, true)
		if callErr != nil {
			if isPermanentRouteError(callErr) {
				br.recordPermanentDetail(ch.ID, callErr.Error(), routeErrorDetail(callErr, ch.APIKey))
			} else if isTransientRouteError(callErr) {
				br.recordTransientDetail(ch.ID, callErr.Error(), routeErrorDetail(callErr, ch.APIKey), routeErrorRetryAfter(callErr))
				if isAdaptiveBackoffError(callErr) && chLim.recordBackoff(br.cooldownUntil(ch.ID)) {
					root.notifyEventSubscribers()
				}
			} else if isProbe {
				br.releaseProbe(ch.ID)
			}
			chSem.release()
			callsUsed++
			stats.recordRequest(time.Now(), curateClient, ch.ID, modelID, 1)
			lastErr = callErr.Error()
			slog.Warn("glossary.pending_review_call_failed", "channel", ch.ID, "model", modelID, "error", callErr)
			break
		}
		br.recordSuccess(ch.ID)
		chSem.release()
		callsUsed++

		stats.recordRequest(time.Now(), curateClient, ch.ID, modelID, 1)
		_ = st.RecordUsage(store.UsageAttempt{
			Channel:          "cloud",
			ModelKey:         modelID,
			PromptTokens:     res.promptTokens,
			CompletionTokens: res.completionTokens,
			Chars:            0,
			Estimated:        res.estimated,
		})

		adopt, rejectIDs, pErr := parsePendingReviewJSON(res.text, validIDs)
		if pErr != nil {
			lastErr = pErr.Error()
			slog.Warn("glossary.pending_review_json_invalid", "channel", ch.ID, "model", modelID)
			continue
		}
		allAdopt = append(allAdopt, adopt...)
		allRejectIDs = append(allRejectIDs, rejectIDs...)
		root.changeOp(opID, func(o *Operation) {
			o.Progress = int64(bIdx + 1)
			o.Total = int64(totalBatches)
		})
	}

	if len(allAdopt) == 0 && len(allRejectIDs) == 0 {
		status := "failed"
		if lastErr == "" {
			status = "done"
		}
		batchID, _ := st.RecordGlossaryBatchMeta(opID, targetLang, status, lastErr, callsUsed, today, 0)
		return CurateRunResult{
			BatchID:    batchID,
			CallsUsed:  callsUsed,
			Candidates: len(pending),
			Error:      lastErr,
		}
	}

	applied, err := st.ApplyPendingReviewBatch(ctx, store.PendingReviewBatchInput{
		OperationID: opID,
		TargetLang:  targetLang,
		Adopt:       allAdopt,
		RejectIDs:   allRejectIDs,
		CallsUsed:   callsUsed,
		Day:         today,
	})
	if err != nil {
		return CurateRunResult{CallsUsed: callsUsed, Error: "storage_unavailable"}
	}
	root.invalidateGlossaryCache()
	return CurateRunResult{
		BatchID:       applied.BatchID,
		AddedCount:    applied.AdoptedCount,
		RejectedCount: applied.RejectedCount,
		CallsUsed:     callsUsed,
		Candidates:    len(pending),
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
		return false, "manual_mode"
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
	st := root.ensureTranslationStore()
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
		return false, "manual_mode"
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
