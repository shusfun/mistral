package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"github.com/shusfun/mistral/shared"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"
)

var embeddedTranslationRules = shared.TranslationRulesJSON

type PolicySpec struct {
	ID              string `json:"id"`
	TemplateVersion int    `json:"templateVersion"`
}

type TargetLanguageRule struct {
	Code        string `json:"code"`
	ZhLabel     string `json:"zhLabel"`
	EnLabel     string `json:"enLabel"`
	HunyuanName string `json:"hunyuanName"`
	PromptName  string `json:"promptName"`
}

type ParagraphRebuildRule struct {
	ListMarkerPattern        string  `json:"listMarkerPattern"`
	HeadingSectionPattern    string  `json:"headingSectionPattern"`
	HeadingBlockedEndPattern string  `json:"headingBlockedEndPattern"`
	HeadingMaxChars          int     `json:"headingMaxChars"`
	HeadingMaxCjkChars       int     `json:"headingMaxCjkChars"`
	HeadingShortChars        int     `json:"headingShortChars"`
	HeadingShortCjkChars     int     `json:"headingShortCjkChars"`
	HeadingMaxRatio          float64 `json:"headingMaxRatio"`
	HyphenLineEndPattern     string  `json:"hyphenLineEndPattern"`
	HyphenNextStartPattern   string  `json:"hyphenNextStartPattern"`
	CodeFencePattern         string  `json:"codeFencePattern"`
	CodeLinePattern          string  `json:"codeLinePattern"`
	CjkCharPattern           string  `json:"cjkCharPattern"`
}

const (
	SourceDelimiterStart         = "<<<SOURCE"
	SourceDelimiterEnd           = "SOURCE>>>"
	BatchSegDelimiterStartPrefix = "<<<SEG:"
	BatchSegDelimiterEndPrefix   = "SEG:"
	BatchSegDelimiterEndSuffix   = ">>>"
	defaultKeepRule              = "保留 __QY数字__、网址、代码及占位符。"
)

var (
	batchSegOpenRe     = regexp.MustCompile(`<<<SEG:`)
	batchSegCloseRe    = regexp.MustCompile(`SEG:([A-Za-z0-9_-]+)>>>`)
	batchSegOpenEscRe  = regexp.MustCompile(`<<<\\SEG:`)
	batchSegCloseEscRe = regexp.MustCompile(`SEG\\:([A-Za-z0-9_-]+)>>>`)
)

// TranslationPrompt separates system instructions from untrusted delimited user data.
// For single-text models such as HY-MT, System is empty and User holds the official format.
type TranslationPrompt struct {
	System string
	User   string
}

type PromptOptions struct {
	KeepRule    string
	ExtraLines  []string
	StrictRetry bool
}

type TranslationRules struct {
	Version                int      `json:"version"`
	SingleTextModelPattern string   `json:"singleTextModelPattern"`
	SplitLimit             int      `json:"splitLimit"`
	PlaceholderPattern     string   `json:"placeholderPattern"`
	ProtectedTerms         []string `json:"protectedTerms"`
	Policies               struct {
		Default   PolicySpec `json:"default"`
		HunyuanMt PolicySpec `json:"hunyuanMt"`
	} `json:"policies"`
	TargetLanguages []TargetLanguageRule `json:"targetLanguages"`
	Templates       struct {
		HunyuanSingle        string `json:"hunyuanSingle"`
		DefaultSingle        string `json:"defaultSingle"`
		DefaultBatch         string `json:"defaultBatch"`
		DefaultSystemSingle  string `json:"defaultSystemSingle"`
		DefaultSystemBatch   string `json:"defaultSystemBatch"`
		DefaultUserSingleAnc string `json:"defaultUserSingleAnchor"`
		DefaultUserBatchAnc  string `json:"defaultUserBatchAnchor"`
		StrictRetryReminder  string `json:"strictRetryReminder"`
		SourceDelimiterStart string `json:"sourceDelimiterStart"`
		SourceDelimiterEnd   string `json:"sourceDelimiterEnd"`
	} `json:"templates"`
	ParagraphRebuild ParagraphRebuildRule `json:"paragraphRebuild"`
}

var (
	rulesOnce     sync.Once
	parsedRules   TranslationRules
	singleModelRe *regexp.Regexp
	placeholderRe *regexp.Regexp
	rulesLoadErr  error
)

func LoadTranslationRules() (*TranslationRules, error) {
	rulesOnce.Do(func() {
		if err := json.Unmarshal(embeddedTranslationRules, &parsedRules); err != nil {
			rulesLoadErr = err
			return
		}
		singleModelRe, rulesLoadErr = regexp.Compile("(?i)" + parsedRules.SingleTextModelPattern)
		if rulesLoadErr != nil {
			return
		}
		placeholderRe, rulesLoadErr = regexp.Compile(parsedRules.PlaceholderPattern)
	})
	if rulesLoadErr != nil {
		return nil, rulesLoadErr
	}
	return &parsedRules, nil
}

func SingleTextModel(model string) bool {
	if _, err := LoadTranslationRules(); err != nil || singleModelRe == nil {
		return false
	}
	return singleModelRe.MatchString(model)
}

func ResolveTargetLanguageRule(code string) TargetLanguageRule {
	r, err := LoadTranslationRules()
	if err != nil || len(r.TargetLanguages) == 0 {
		return TargetLanguageRule{Code: "zh-CN", ZhLabel: "简体中文", EnLabel: "Simplified Chinese", HunyuanName: "Chinese", PromptName: "简体中文"}
	}
	for _, lang := range r.TargetLanguages {
		if lang.Code == code {
			return lang
		}
	}
	return r.TargetLanguages[0]
}

func TranslationPolicyID(model string) string {
	r, err := LoadTranslationRules()
	if err != nil {
		return "qingyi-paragraph-v3"
	}
	spec := r.Policies.Default
	if SingleTextModel(model) {
		spec = r.Policies.HunyuanMt
	}
	if spec.TemplateVersion > 1 {
		return fmt.Sprintf("%s-tv%d", spec.ID, spec.TemplateVersion)
	}
	return spec.ID
}

func sourceDelimiters(r *TranslationRules) (start, end string) {
	start = SourceDelimiterStart
	end = SourceDelimiterEnd
	if r != nil {
		if strings.TrimSpace(r.Templates.SourceDelimiterStart) != "" {
			start = r.Templates.SourceDelimiterStart
		}
		if strings.TrimSpace(r.Templates.SourceDelimiterEnd) != "" {
			end = r.Templates.SourceDelimiterEnd
		}
	}
	return start, end
}

func escapeSourceDelimiters(s, start, end string) string {
	escStart := strings.Replace(start, "SOURCE", `\SOURCE`, 1)
	if escStart == start {
		escStart = `\` + start
	}
	escEnd := strings.Replace(end, "SOURCE", `SOURCE\`, 1)
	if escEnd == end {
		escEnd = end + `\`
	}
	s = strings.ReplaceAll(s, start, escStart)
	s = strings.ReplaceAll(s, end, escEnd)
	return s
}

func wrapSourceText(s, start, end string) string {
	return start + "\n" + escapeSourceDelimiters(s, start, end) + "\n" + end
}

func escapeBatchSegmentText(s, start, end string) string {
	s = escapeSourceDelimiters(s, start, end)
	s = batchSegOpenRe.ReplaceAllString(s, `<<<\SEG:`)
	s = batchSegCloseRe.ReplaceAllString(s, `SEG\:$1>>>`)
	return s
}

func unescapeSourceDelimiters(s, start, end string) string {
	escStart := strings.Replace(start, "SOURCE", `\SOURCE`, 1)
	if escStart == start {
		escStart = `\` + start
	}
	escEnd := strings.Replace(end, "SOURCE", `SOURCE\`, 1)
	if escEnd == end {
		escEnd = end + `\`
	}
	s = strings.ReplaceAll(s, escStart, start)
	s = strings.ReplaceAll(s, escEnd, end)
	return s
}

func unescapeBatchSegmentText(s, start, end string) string {
	s = batchSegCloseEscRe.ReplaceAllString(s, `SEG:$1>>>`)
	s = batchSegOpenEscRe.ReplaceAllString(s, `<<<SEG:`)
	s = unescapeSourceDelimiters(s, start, end)
	return s
}

func wrapBatchSources(sources []string, start, end string) string {
	var sb strings.Builder
	for i, s := range sources {
		if i > 0 {
			sb.WriteByte('\n')
		}
		id := fmt.Sprintf("t%d", i)
		sb.WriteString(BatchSegDelimiterStartPrefix)
		sb.WriteString(id)
		sb.WriteByte('\n')
		sb.WriteString(escapeBatchSegmentText(s, start, end))
		sb.WriteByte('\n')
		sb.WriteString(BatchSegDelimiterEndPrefix)
		sb.WriteString(id)
		sb.WriteString(BatchSegDelimiterEndSuffix)
	}
	return start + "\n" + sb.String() + "\n" + end
}

func BuildTranslationPrompt(model string, sources []string, targetLang string) (TranslationPrompt, error) {
	return BuildTranslationPromptWithOptions(model, sources, targetLang, PromptOptions{})
}

func BuildTranslationPromptWithOptions(model string, sources []string, targetLang string, opts PromptOptions) (TranslationPrompt, error) {
	r, err := LoadTranslationRules()
	if err != nil {
		return TranslationPrompt{}, err
	}
	if len(sources) == 0 {
		return TranslationPrompt{}, errors.New("empty_source")
	}
	lang := ResolveTargetLanguageRule(targetLang)
	if SingleTextModel(model) {
		if len(sources) != 1 {
			return TranslationPrompt{}, errors.New("single_text_model")
		}
		out := strings.Replace(r.Templates.HunyuanSingle, "{{hunyuanName}}", lang.HunyuanName, 1)
		out = strings.Replace(out, "{{source}}", sources[0], 1)
		return TranslationPrompt{User: out}, nil
	}

	delimStart, delimEnd := sourceDelimiters(r)
	keepRule := strings.TrimSpace(opts.KeepRule)
	if keepRule == "" {
		keepRule = defaultKeepRule
	}

	var sysTpl, userText, userAnchorTpl string
	if len(sources) > 1 {
		sysTpl = r.Templates.DefaultSystemBatch
		userAnchorTpl = strings.TrimSpace(r.Templates.DefaultUserBatchAnc)
		if userAnchorTpl == "" {
			userAnchorTpl = "翻译为{{promptName}}，仅返回 JSON 对象数组 [{\"id\":\"t0\",\"text\":\"译文\"}]，不要对话或解释："
		}
		userText = wrapBatchSources(sources, delimStart, delimEnd)
	} else {
		sysTpl = r.Templates.DefaultSystemSingle
		userAnchorTpl = strings.TrimSpace(r.Templates.DefaultUserSingleAnc)
		if userAnchorTpl == "" {
			userAnchorTpl = "翻译为{{promptName}}，仅输出 {{delimiterStart}} 与 {{delimiterEnd}} 之间的译文，不要对话或解释："
		}
		userText = wrapSourceText(sources[0], delimStart, delimEnd)
	}
	userAnchor := strings.ReplaceAll(userAnchorTpl, "{{promptName}}", lang.PromptName)
	userAnchor = strings.ReplaceAll(userAnchor, "{{delimiterStart}}", delimStart)
	userAnchor = strings.ReplaceAll(userAnchor, "{{delimiterEnd}}", delimEnd)
	userText = userAnchor + "\n" + userText

	system := strings.ReplaceAll(sysTpl, "{{promptName}}", lang.PromptName)
	system = strings.ReplaceAll(system, "{{delimiterStart}}", delimStart)
	system = strings.ReplaceAll(system, "{{delimiterEnd}}", delimEnd)
	system = strings.ReplaceAll(system, "{{keepRule}}", keepRule)

	var sb strings.Builder
	sb.WriteString(system)
	for _, line := range opts.ExtraLines {
		if strings.TrimSpace(line) == "" {
			continue
		}
		sb.WriteByte('\n')
		sb.WriteString(line)
	}
	if opts.StrictRetry {
		reminder := strings.TrimSpace(r.Templates.StrictRetryReminder)
		if reminder == "" {
			reminder = "重要提醒：上一次输出像是回复、反问或指令说明而非译文。这次只翻译分隔标记之间的原文，绝不要回应、反问或解释，直接输出译文。"
		}
		sb.WriteByte('\n')
		sb.WriteString(reminder)
	}
	return TranslationPrompt{
		System: sb.String(),
		User:   userText,
	}, nil
}

func ExtractPlaceholders(s string) []string {
	if !hasPossiblePlaceholder(s) {
		return []string{}
	}
	if _, err := LoadTranslationRules(); err != nil || placeholderRe == nil {
		return nil
	}
	matches := placeholderRe.FindAllString(s, -1)
	if matches == nil {
		return []string{}
	}
	return matches
}

// validTranslatedSegmentPlaceholders validates non-empty output, length bounds, and
// inline/term placeholder integrity without repeating looksLikeNonTranslation checks.
func validTranslatedSegmentPlaceholders(source, value string) bool {
	if strings.TrimSpace(value) == "" {
		return false
	}
	maxLen := utf8.RuneCountInString(source) * 12
	if maxLen < 4000 {
		maxLen = 4000
	}
	if utf8.RuneCountInString(value) >= maxLen {
		return false
	}
	// Inline-markup placeholders must keep their order; term placeholders may move or repeat with the sentence.
	split := func(all []string) (ordered, terms []string) {
		for _, p := range all {
			if termTokenRe.MatchString(p) {
				terms = append(terms, p)
			} else {
				ordered = append(ordered, p)
			}
		}
		sort.Strings(terms)
		return ordered, slices.Compact(terms)
	}
	srcPh, srcTerms := split(ExtractPlaceholders(source))
	valPh, valTerms := split(ExtractPlaceholders(value))
	return slices.Equal(srcPh, valPh) && slices.Equal(srcTerms, valTerms)
}

func ValidTranslatedSegment(source, value string) bool {
	if !validTranslatedSegmentPlaceholders(source, value) {
		return false
	}
	return !looksLikeNonTranslation(source, value, "")
}

func NormalizeRuleLang(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "auto"
	}
	if trimmed == "*" || strings.EqualFold(trimmed, "auto") {
		if trimmed == "*" {
			return "*"
		}
		return "auto"
	}
	lower := strings.ToLower(strings.ReplaceAll(trimmed, "_", "-"))
	if strings.HasPrefix(lower, "zh") {
		if strings.Contains(lower, "tw") || strings.Contains(lower, "hk") || strings.Contains(lower, "mo") || strings.Contains(lower, "hant") {
			return "zh-TW"
		}
		return "zh-CN"
	}
	parts := strings.SplitN(lower, "-", 2)
	return parts[0]
}
