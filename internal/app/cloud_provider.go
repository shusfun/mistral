package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/store"
)

type chatUsageResult struct {
	text             string
	promptTokens     int64
	completionTokens int64
	estimated        bool
}

type chunkInvoker func(ctx context.Context, chunk string) (chatUsageResult, string, error)

func extractChatCompletionWithUsage(body []byte, sourceChars int) (chatUsageResult, error) {
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
			Text string `json:"text"`
		} `json:"choices"`
		Usage *struct {
			PromptTokens     int64 `json:"prompt_tokens"`
			CompletionTokens int64 `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return chatUsageResult{}, errors.New("invalid_response")
	}
	if len(parsed.Choices) == 0 {
		return chatUsageResult{}, errors.New("empty_response")
	}
	txt := stripCodeFences(parsed.Choices[0].Message.Content)
	if txt == "" {
		txt = stripCodeFences(parsed.Choices[0].Text)
	}
	if txt == "" {
		return chatUsageResult{}, errors.New("empty_response")
	}
	res := chatUsageResult{text: txt}
	if parsed.Usage != nil && (parsed.Usage.PromptTokens > 0 || parsed.Usage.CompletionTokens > 0) {
		res.promptTokens = parsed.Usage.PromptTokens
		res.completionTokens = parsed.Usage.CompletionTokens
	} else {
		fillEstimatedUsage(&res, sourceChars)
	}
	return res, nil
}

func SplitLongSegment(source string, limit int) []string {
	if limit <= 0 {
		limit = 900
	}
	if utf8.RuneCountInString(source) <= limit {
		return []string{source}
	}
	var parts []string
	var cur strings.Builder
	curLen := 0
	flush := func() {
		if cur.Len() > 0 {
			parts = append(parts, cur.String())
			cur.Reset()
			curLen = 0
		}
	}
	runes := []rune(source)
	start := 0
	for i := 0; i < len(runes); i++ {
		r := runes[i]
		isBoundary := r == '\n' || r == '。' || r == '！' || r == '？' || r == '；' ||
			((r == '.' || r == '!' || r == '?' || r == ';') && (i+1 == len(runes) || runes[i+1] == ' ' || runes[i+1] == '\n'))
		if isBoundary || i+1 == len(runes) {
			piece := string(runes[start : i+1])
			pieceLen := i + 1 - start
			if curLen > 0 && curLen+pieceLen > limit {
				flush()
			}
			if pieceLen > limit {
				flush()
				for pStart := 0; pStart < len(runes[start:i+1]); pStart += limit {
					pEnd := pStart + limit
					if pEnd > i+1-start {
						pEnd = i + 1 - start
					}
					parts = append(parts, string(runes[start+pStart:start+pEnd]))
				}
			} else {
				cur.WriteString(piece)
				curLen += pieceLen
			}
			start = i + 1
		}
	}
	flush()
	if len(parts) == 0 {
		return []string{source}
	}
	return parts
}

func (a *App) translateWithSplit(ctx context.Context, channel, promptModel, source, targetLang, trace string, invoke chunkInvoker) (string, string, error) {
	return a.translateWithSplitOpts(ctx, channel, promptModel, source, targetLang, trace, true, invoke)
}

func (a *App) translateWithSplitOpts(ctx context.Context, channel, promptModel, source, targetLang, trace string, recordUsage bool, invoke chunkInvoker) (string, string, error) {
	custom := a.customProtectedTerms()
	if keepsOriginal(source, custom) {
		return source, "", nil
	}
	// Cloud channels do NOT replace code identifiers or protected terms with __QY9xxx__ placeholders;
	// they preserve them via prompt instructions while keeping strict inline-placeholder validation.
	if channel == "local" {
		if shielded, terms := shieldTerms(source, custom); terms != nil {
			out, proto, err := a.translateWholeOpts(ctx, channel, promptModel, shielded, targetLang, trace, recordUsage, invoke)
			if err == nil {
				return unshieldTerms(out, terms), proto, nil
			}
			if err.Error() != "invalid_response" || errors.Is(err, errLocalNonTranslation) || ctx.Err() != nil {
				return "", proto, err
			}
			// The model lost a term placeholder: a coherent sentence matters more than the term, so translate it unshielded.
			slog.Info("translation.stage", "traceId", traceRoot(trace), "phase", "translate.term_fallback", "outcome", "success", "channel", channel, "terms", len(terms), "code.file.path", "internal/app/cloud_provider.go", "code.function.name", "translateWithSplit")
		}
	}
	return a.translateShieldedOpts(ctx, channel, promptModel, source, targetLang, trace, recordUsage, invoke)
}

func (a *App) translateShielded(ctx context.Context, channel, promptModel, source, targetLang, trace string, invoke chunkInvoker) (string, string, error) {
	return a.translateShieldedOpts(ctx, channel, promptModel, source, targetLang, trace, true, invoke)
}

func (a *App) translateShieldedOpts(ctx context.Context, channel, promptModel, source, targetLang, trace string, recordUsage bool, invoke chunkInvoker) (string, string, error) {
	out, proto, err := a.translateWholeOpts(ctx, channel, promptModel, source, targetLang, trace, recordUsage, invoke)
	if err == nil || err.Error() != "invalid_response" || errors.Is(err, errLocalNonTranslation) || ctx.Err() != nil {
		return out, proto, err
	}
	if _, e := LoadTranslationRules(); e != nil || placeholderRe == nil {
		return "", proto, err
	}
	locs := placeholderRe.FindAllStringIndex(source, -1)
	if len(locs) == 0 || len(locs) > maxProtectedPlaceholders {
		return "", proto, err
	}
	// The model lost or reordered placeholders: translate the text between them piece by piece so inline markup keeps its place.
	var joined strings.Builder
	var lastProto string
	piece := func(text string) error {
		trimmed := strings.TrimSpace(text)
		if strings.IndexFunc(trimmed, unicode.IsLetter) < 0 {
			joined.WriteString(text)
			return nil
		}
		start := strings.Index(text, trimmed)
		translated, p, e := a.translateWholeOpts(ctx, channel, promptModel, trimmed, targetLang, trace, recordUsage, invoke)
		if e != nil {
			return e
		}
		if p != "" {
			lastProto = p
		}
		joined.WriteString(text[:start] + translated + text[start+len(trimmed):])
		return nil
	}
	pos := 0
	for _, loc := range locs {
		if e := piece(source[pos:loc[0]]); e != nil {
			return "", lastProto, e
		}
		joined.WriteString(source[loc[0]:loc[1]])
		pos = loc[1]
	}
	if e := piece(source[pos:]); e != nil {
		return "", lastProto, e
	}
	if !ValidTranslatedSegment(source, joined.String()) {
		return "", lastProto, err
	}
	slog.Info("translation.stage", "traceId", traceRoot(trace), "phase", "translate.placeholder_fallback", "outcome", "success", "channel", channel, "pieces", len(locs)+1, "code.file.path", "internal/app/cloud_provider.go", "code.function.name", "translateWithSplit")
	return joined.String(), lastProto, nil
}

func (a *App) translateWhole(ctx context.Context, channel, promptModel, source, targetLang, trace string, invoke chunkInvoker) (string, string, error) {
	return a.translateWholeOpts(ctx, channel, promptModel, source, targetLang, trace, true, invoke)
}

func (a *App) translateWholeOpts(ctx context.Context, channel, promptModel, source, targetLang, trace string, recordUsage bool, invoke chunkInvoker) (string, string, error) {
	splitLimit := 900
	if r, err := LoadTranslationRules(); err == nil && r.SplitLimit > 0 {
		splitLimit = r.SplitLimit
	}
	chunks := []string{source}
	if SingleTextModel(promptModel) {
		chunks = SplitLongSegment(source, splitLimit)
	}
	var st *store.Store
	if recordUsage {
		st = a.root().ensureTranslationStore()
	}
	var outParts []string
	var lastProto string
	for _, chunk := range chunks {
		trimmed := strings.TrimSpace(chunk)
		if trimmed == "" {
			outParts = append(outParts, chunk)
			continue
		}
		res, proto, err := invoke(ctx, trimmed)
		if proto != "" {
			lastProto = proto
		}
		if st != nil {
			if err == nil {
				_ = st.RecordUsage(store.UsageAttempt{
					Channel:          channel,
					ModelKey:         promptModel,
					PromptTokens:     res.promptTokens,
					CompletionTokens: res.completionTokens,
					Chars:            int64(utf8.RuneCountInString(trimmed)),
					Estimated:        res.estimated,
				})
			} else if channel == "cloud" {
				_ = st.RecordUsage(store.UsageAttempt{
					Channel:  "cloud",
					ModelKey: promptModel,
					Chars:    int64(utf8.RuneCountInString(trimmed)),
				})
			}
		}
		if err != nil {
			return "", lastProto, err
		}
		outParts = append(outParts, res.text)
	}
	joined := strings.Join(outParts, "")
	if len(chunks) > 1 {
		joined = strings.Join(outParts, " ")
		if strings.Contains(targetLang, "zh") || targetLang == "ja" {
			joined = strings.Join(outParts, "")
		}
	}
	if looksLikeNonTranslation(source, joined, targetLang) {
		if channel == "local" {
			return "", lastProto, errLocalNonTranslation
		}
		return "", lastProto, errors.New(errCodeCloudNonTranslation)
	}
	if !ValidTranslatedSegment(source, joined) {
		return "", lastProto, errors.New("invalid_response")
	}
	return joined, lastProto, nil
}

func (a *App) translateChatWithSplit(ctx context.Context, channel, endpoint, bearer, modelID, promptModel, source, targetLang, trace string) (string, error) {
	isLocal := channel == "local"
	out, _, err := a.translateWithSplit(ctx, channel, promptModel, source, targetLang, trace, func(callCtx context.Context, chunk string) (chatUsageResult, string, error) {
		attempt := func(strict bool) (chatUsageResult, error) {
			prompt, pErr := BuildTranslationPromptWithOptions(promptModel, []string{chunk}, targetLang, PromptOptions{StrictRetry: strict})
			if pErr != nil {
				return chatUsageResult{}, pErr
			}
			return callOpenAIChat(callCtx, endpoint, bearer, modelID, prompt, chunk, trace, llmCallOptions{
				sendTemp:   isLocal,
				maxTokens:  resolveMaxTokens(0, chunk),
				isLocal:    isLocal,
				targetLang: targetLang,
			})
		}
		res, err := attempt(false)
		if err != nil && !SingleTextModel(promptModel) && callCtx.Err() == nil && (err.Error() == errCodeCloudNonTranslation || errors.Is(err, errLocalNonTranslation)) {
			slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.non_translation_retry", "outcome", "retry", "channel", channel, "model", promptModel, "code.file.path", "internal/app/cloud_provider.go", "code.function.name", "translateChatWithSplit")
			res, err = attempt(true)
		}
		return res, "openai_chat", err
	})
	return out, err
}

func localCacheScope(target *App) string {
	if target == nil {
		return ""
	}
	root := target.root()
	target.mu.Lock()
	model := target.config.Model
	ver := target.config.ModelVersion
	target.mu.Unlock()
	if model == "" {
		return ""
	}
	weightRev := model
	root.mu.Lock()
	if in, ok := root.modelLocked(model, ver); ok && in.SHA256 != "" {
		weightRev = in.Version + ":" + in.SHA256
	}
	root.mu.Unlock()
	return "local:" + weightRev + ":" + TranslationPolicyID(model)
}

func (a *App) translateViaChannelWithMeta(ctx context.Context, ch Channel, modelOverride, source, targetLang, trace string) (string, string, string, error) {
	tr, proto, detectedLang, _, err := a.translateViaChannelOpts(ctx, ch, modelOverride, source, targetLang, trace, true, true, nil)
	return tr, proto, detectedLang, err
}

func (a *App) translateViaChannelWithGlossary(ctx context.Context, ch Channel, modelOverride, source, targetLang, trace string, matchedGlossary []store.GlossaryEntry) (string, string, string, error) {
	tr, proto, detectedLang, _, err := a.translateViaChannelOpts(ctx, ch, modelOverride, source, targetLang, trace, true, true, matchedGlossary)
	return tr, proto, detectedLang, err
}

func (a *App) probeChannelTranslation(ctx context.Context, ch Channel, modelOverride, source, targetLang, trace string) (string, string, []string, error) {
	tr, proto, _, adaptations, err := a.translateViaChannelOpts(ctx, ch, modelOverride, source, targetLang, trace, false, false, nil)
	return tr, proto, adaptations, err
}

func (a *App) translateViaChannel(ctx context.Context, ch Channel, modelOverride, source, targetLang, trace string) (string, string, error) {
	tr, proto, _, _, err := a.translateViaChannelOpts(ctx, ch, modelOverride, source, targetLang, trace, true, true, nil)
	return tr, proto, err
}

func (a *App) translateViaChannelOpts(ctx context.Context, ch Channel, modelOverride, source, targetLang, trace string, recordUsage, persistDetected bool, matchedGlossary []store.GlossaryEntry) (string, string, string, []string, error) {
	root := a.root()
	var st *store.Store
	if recordUsage {
		st = root.ensureTranslationStore()
	}

	if ch.Kind == "deepl" {
		chars := utf8.RuneCountInString(source)
		res, err := callDeepLSingleWithMeta(ctx, ch.BaseURL, ch.APIKey, source, targetLang, trace)
		if st != nil {
			if err == nil {
				outChars := utf8.RuneCountInString(res.text)
				_ = st.RecordUsage(store.UsageAttempt{
					Channel:          "cloud",
					ModelKey:         "deepl",
					PromptTokens:     int64(math.Ceil(float64(chars) / 3.5)),
					CompletionTokens: int64(math.Ceil(float64(outChars) / 3.5)),
					Chars:            int64(chars),
					Estimated:        true,
				})
			} else {
				_ = st.RecordUsage(store.UsageAttempt{
					Channel:  "cloud",
					ModelKey: "deepl",
					Chars:    int64(chars),
				})
			}
		}
		return res.text, "deepl", res.detectedSourceLang, nil, err
	}

	modelID := strings.TrimSpace(modelOverride)
	if modelID == "" {
		modelID = strings.TrimSpace(ch.Model)
	}
	if modelID == "" {
		return "", "", "", nil, &protocolHTTPError{Code: "model_required", Permanent: true}
	}
	var allAdaptations []string
	custom := root.customProtectedTerms()
	tr, proto, err := root.translateWithSplitOpts(ctx, "cloud", modelID, source, targetLang, trace, recordUsage, func(callCtx context.Context, chunk string) (chatUsageResult, string, error) {
		attempt := func(strict bool) (chatUsageResult, string, error) {
			protected := matchedProtectedTerms(chunk, custom)
			prompt, pErr := BuildCloudTranslationPrompt(modelID, []string{chunk}, targetLang, protected, matchedGlossary, strict)
			if pErr != nil {
				return chatUsageResult{}, "", pErr
			}
			res, p, learned, cErr := root.callLLMChannelWithPromptOpts(callCtx, ch, modelID, prompt, chunk, targetLang, trace, persistDetected, false)
			if len(learned) > 0 {
				allAdaptations, _ = mergeAdaptationLists(allAdaptations, learned)
			}
			return res, p, cErr
		}
		res, p, cErr := attempt(false)
		if cErr != nil && cErr.Error() == errCodeCloudNonTranslation && callCtx.Err() == nil {
			slog.Warn("translation.stage", "traceId", traceRoot(trace), "phase", "translate.non_translation_retry", "outcome", "retry", "channel", "cloud", "model", modelID, "code.file.path", "internal/app/cloud_provider.go", "code.function.name", "translateViaChannelOpts")
			res, p, cErr = attempt(true)
		}
		return res, p, cErr
	})
	return tr, proto, "", allAdaptations, err
}
