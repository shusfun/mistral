package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"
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
	txt := strings.TrimSpace(parsed.Choices[0].Message.Content)
	if txt == "" {
		txt = strings.TrimSpace(parsed.Choices[0].Text)
	}
	if txt == "" {
		return chatUsageResult{}, errors.New("empty_response")
	}
	if strings.HasPrefix(txt, "```") && strings.HasSuffix(txt, "```") {
		lines := strings.Split(txt, "\n")
		if len(lines) >= 3 {
			txt = strings.TrimSpace(strings.Join(lines[1:len(lines)-1], "\n"))
		}
	}
	res := chatUsageResult{text: txt}
	if parsed.Usage != nil && (parsed.Usage.PromptTokens > 0 || parsed.Usage.CompletionTokens > 0) {
		res.promptTokens = parsed.Usage.PromptTokens
		res.completionTokens = parsed.Usage.CompletionTokens
	} else {
		outChars := utf8.RuneCountInString(txt)
		res.promptTokens = int64(math.Ceil(float64(sourceChars) / 3.5))
		res.completionTokens = int64(math.Ceil(float64(outChars) / 3.5))
		res.estimated = true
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

func (a *App) callChatEndpointDetailed(ctx context.Context, endpoint, bearer, modelID, promptModel, source, targetLang, trace string) (chatUsageResult, error) {
	prompt, err := BuildTranslationPrompt(promptModel, []string{source}, targetLang)
	if err != nil {
		return chatUsageResult{}, err
	}
	encoded, err := json.Marshal(map[string]any{
		"model": modelID,
		"messages": []map[string]string{
			{"role": "user", "content": prompt},
		},
		"temperature": 0.1,
		"stream":      false,
	})
	if err != nil {
		return chatUsageResult{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return chatUsageResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	if trace != "" {
		req.Header.Set("traceparent", trace)
	}
	client := &http.Client{Timeout: 90 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return chatUsageResult{}, errors.New("cancelled")
		}
		return chatUsageResult{}, errors.New("engine_connection_failed")
	}
	defer resp.Body.Close()
	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return chatUsageResult{}, errors.New("invalid_response")
	}
	if resp.StatusCode != 200 {
		if bearer == "" && resp.StatusCode >= http.StatusInternalServerError {
			return chatUsageResult{}, errors.New("engine_inference_failed")
		}
		if resp.StatusCode == 401 || resp.StatusCode == 403 {
			return chatUsageResult{}, errors.New("cloud_key_required")
		}
		if resp.StatusCode == 429 {
			return chatUsageResult{}, errors.New("cloud_rate_limited")
		}
		return chatUsageResult{}, errors.New("operation_failed")
	}
	out, err := extractChatCompletionWithUsage(respBytes, utf8.RuneCountInString(source))
	if err != nil {
		return chatUsageResult{}, err
	}
	if !ValidTranslatedSegment(source, out.text) {
		return chatUsageResult{}, errors.New("invalid_response")
	}
	return out, nil
}

func (a *App) translateChatWithSplit(ctx context.Context, channel, endpoint, bearer, modelID, promptModel, source, targetLang, trace string) (string, error) {
	custom := a.customProtectedTerms()
	if keepsOriginal(source, custom) {
		return source, nil
	}
	if shielded, terms := shieldTerms(source, custom); terms != nil {
		out, err := a.translateChatWhole(ctx, channel, endpoint, bearer, modelID, promptModel, shielded, targetLang, trace)
		if err == nil {
			return unshieldTerms(out, terms), nil
		}
		if err.Error() != "invalid_response" || ctx.Err() != nil {
			return "", err
		}
		// The model lost a term placeholder: a coherent sentence matters more than the term, so translate it unshielded.
		slog.Info("translation.stage", "traceId", traceRoot(trace), "phase", "translate.term_fallback", "outcome", "success", "channel", channel, "terms", len(terms), "code.file.path", "internal/app/cloud_provider.go", "code.function.name", "translateChatWithSplit")
	}
	return a.translateShielded(ctx, channel, endpoint, bearer, modelID, promptModel, source, targetLang, trace)
}

func (a *App) translateShielded(ctx context.Context, channel, endpoint, bearer, modelID, promptModel, source, targetLang, trace string) (string, error) {
	out, err := a.translateChatWhole(ctx, channel, endpoint, bearer, modelID, promptModel, source, targetLang, trace)
	if err == nil || err.Error() != "invalid_response" || ctx.Err() != nil {
		return out, err
	}
	if _, e := LoadTranslationRules(); e != nil || placeholderRe == nil {
		return "", err
	}
	locs := placeholderRe.FindAllStringIndex(source, -1)
	if len(locs) == 0 || len(locs) > maxProtectedPlaceholders {
		return "", err
	}
	// The model lost or reordered placeholders: translate the text between them piece by piece so inline markup keeps its place.
	var joined strings.Builder
	piece := func(text string) error {
		trimmed := strings.TrimSpace(text)
		if strings.IndexFunc(trimmed, unicode.IsLetter) < 0 {
			joined.WriteString(text)
			return nil
		}
		start := strings.Index(text, trimmed)
		translated, e := a.translateChatWhole(ctx, channel, endpoint, bearer, modelID, promptModel, trimmed, targetLang, trace)
		if e != nil {
			return e
		}
		joined.WriteString(text[:start] + translated + text[start+len(trimmed):])
		return nil
	}
	pos := 0
	for _, loc := range locs {
		if e := piece(source[pos:loc[0]]); e != nil {
			return "", e
		}
		joined.WriteString(source[loc[0]:loc[1]])
		pos = loc[1]
	}
	if e := piece(source[pos:]); e != nil {
		return "", e
	}
	if !ValidTranslatedSegment(source, joined.String()) {
		return "", err
	}
	slog.Info("translation.stage", "traceId", traceRoot(trace), "phase", "translate.placeholder_fallback", "outcome", "success", "channel", channel, "pieces", len(locs)+1, "code.file.path", "internal/app/cloud_provider.go", "code.function.name", "translateChatWithSplit")
	return joined.String(), nil
}

func (a *App) translateChatWhole(ctx context.Context, channel, endpoint, bearer, modelID, promptModel, source, targetLang, trace string) (string, error) {
	splitLimit := 900
	if r, err := LoadTranslationRules(); err == nil && r.SplitLimit > 0 {
		splitLimit = r.SplitLimit
	}
	chunks := []string{source}
	if SingleTextModel(promptModel) {
		chunks = SplitLongSegment(source, splitLimit)
	}
	st := a.root().ensureTranslationStore()
	var outParts []string
	for _, chunk := range chunks {
		trimmed := strings.TrimSpace(chunk)
		if trimmed == "" {
			outParts = append(outParts, chunk)
			continue
		}
		res, err := a.callChatEndpointDetailed(ctx, endpoint, bearer, modelID, promptModel, trimmed, targetLang, trace)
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
			return "", err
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
	if !ValidTranslatedSegment(source, joined) {
		return "", errors.New("invalid_response")
	}
	return joined, nil
}

func normalizeChatCompletionsURL(raw string) (string, string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", "", errors.New("cloud_not_configured")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" || u.User != nil {
		return "", "", errors.New("invalid_endpoint")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost")) {
		return "", "", errors.New("invalid_endpoint")
	}
	p := strings.TrimRight(u.Path, "/")
	if !strings.HasSuffix(p, "/chat/completions") {
		if p == "" {
			p = "/v1"
		}
		p += "/chat/completions"
	}
	u.Path = p
	u.Fragment = ""
	return u.String(), strings.ToLower(u.Host), nil
}

func isCloudConfigured(cfg Config) bool {
	if cfg.CloudServiceType == "deepl" {
		return strings.TrimSpace(cfg.DeepLKey) != ""
	}
	return strings.TrimSpace(cfg.CloudAPIURL) != "" &&
		strings.TrimSpace(cfg.CloudModel) != "" &&
		strings.TrimSpace(cfg.CloudAPIKey) != ""
}

func cloudModelLabel(cfg Config) string {
	if cfg.CloudServiceType == "deepl" {
		return "deepl"
	}
	return strings.TrimSpace(cfg.CloudModel)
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

func cloudCacheScope(cfg Config) string {
	if cfg.CloudServiceType == "deepl" {
		if strings.TrimSpace(cfg.DeepLKey) == "" {
			return ""
		}
		ep, err := ResolveDeepLEndpoint(cfg.DeepLURL, cfg.DeepLKey)
		if err != nil {
			return ""
		}
		u, _ := url.Parse(ep)
		return "cloud:deepl:" + strings.ToLower(u.Host) + ":deepl"
	}
	_, host, err := normalizeChatCompletionsURL(cfg.CloudAPIURL)
	if err != nil || strings.TrimSpace(cfg.CloudModel) == "" || strings.TrimSpace(cfg.CloudAPIKey) == "" {
		return ""
	}
	model := strings.TrimSpace(cfg.CloudModel)
	return "cloud:chat:" + host + ":" + model + ":" + TranslationPolicyID(model)
}

func (a *App) resolveScopes(routing, modelParam string) (preferred, fallback, localSc, cloudSc string, target *App) {
	root := a.root()
	root.mu.Lock()
	cfg := root.config
	root.mu.Unlock()

	if routing == "" {
		routing = cfg.TranslateRouting
	}
	if routing == "" {
		routing = "local-first"
	}
	target, _ = root.resolveDeployment(modelParam)
	localSc = localCacheScope(target)
	cloudSc = cloudCacheScope(cfg)

	switch routing {
	case "local-only":
		preferred = localSc
	case "cloud-only":
		preferred = cloudSc
		fallback = localSc
	default:
		preferred = localSc
		fallback = cloudSc
	}
	return preferred, fallback, localSc, cloudSc, target
}

func (a *App) translateViaCloud(ctx context.Context, cfg Config, source, targetLang, trace string) (string, error) {
	root := a.root()
	st := root.ensureTranslationStore()
	var release func()
	if st != nil {
		var err error
		release, err = st.ReserveCloudQuota(cfg.DailyRequestLimit, cfg.DailyTokenLimit)
		if err != nil {
			return "", err
		}
		defer release()
	}

	if cfg.CloudServiceType == "deepl" {
		chars := utf8.RuneCountInString(source)
		tr, err := callDeepLSingle(ctx, cfg.DeepLURL, cfg.DeepLKey, source, targetLang, trace)
		if st != nil {
			if err == nil {
				outChars := utf8.RuneCountInString(tr)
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
		return tr, err
	}

	endpoint, _, err := normalizeChatCompletionsURL(cfg.CloudAPIURL)
	if err != nil {
		return "", err
	}
	modelID := strings.TrimSpace(cfg.CloudModel)
	if modelID == "" {
		return "", errors.New("cloud_not_configured")
	}
	if strings.TrimSpace(cfg.CloudAPIKey) == "" {
		return "", errors.New("cloud_key_required")
	}
	return root.translateChatWithSplit(ctx, "cloud", endpoint, strings.TrimSpace(cfg.CloudAPIKey), modelID, modelID, source, targetLang, trace)
}
