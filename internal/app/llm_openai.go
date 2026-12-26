package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

func callOpenAIChat(ctx context.Context, endpoint, apiKey, modelID string, prompt TranslationPrompt, source, trace string, opts llmCallOptions) (chatUsageResult, error) {
	messages := make([]map[string]string, 0, 2)
	if strings.TrimSpace(prompt.System) != "" {
		messages = append(messages, map[string]string{"role": "system", "content": prompt.System})
	}
	messages = append(messages, map[string]string{"role": "user", "content": prompt.User})
	payload := map[string]any{
		"model":    modelID,
		"messages": messages,
		"stream":   false,
	}
	if opts.sendTemp {
		payload["temperature"] = opts.temp
	}
	if opts.maxTokens > 0 {
		if opts.useMaxCompletionTok {
			payload["max_completion_tokens"] = opts.maxTokens
		} else {
			payload["max_tokens"] = opts.maxTokens
		}
	}
	headers := map[string]string{}
	if apiKey != "" {
		headers["Authorization"] = "Bearer " + apiKey
	}
	if trace != "" {
		headers["traceparent"] = trace
	}
	respBytes, status, retryAfter, err := doJSONRequest(ctx, http.MethodPost, endpoint, headers, payload, 90*time.Second)
	if err != nil {
		if opts.isLocal && err.Error() == "cloud_connection_failed" {
			return chatUsageResult{}, errors.New("engine_connection_failed")
		}
		return chatUsageResult{}, err
	}
	if status != http.StatusOK {
		return chatUsageResult{}, classifyHTTPFailureWithKey(status, retryAfter, respBytes, opts.isLocal, apiKey)
	}
	out, err := extractChatCompletionWithUsage(respBytes, utf8.RuneCountInString(source))
	if err != nil {
		return chatUsageResult{}, err
	}
	if !opts.skipSegmentValidation {
		base := opts.baseMatcher
		if base == nil {
			base = getStaticTermMatcher(opts.protectedTerms)
		}
		if looksLikeNonTranslationWithExtra(source, out.text, opts.targetLang, base, opts.extraKeep) {
			return chatUsageResult{}, newNonTranslationErrorWithExtra(source, out.text, opts.targetLang, base, opts.extraKeep, out, opts.isLocal)
		}
		if !validTranslatedSegmentPlaceholders(source, out.text) {
			return chatUsageResult{}, errors.New("invalid_response")
		}
	}
	return out, nil
}

func callOpenAIResponses(ctx context.Context, endpoint, apiKey, modelID string, prompt TranslationPrompt, source, trace string, opts llmCallOptions) (chatUsageResult, error) {
	payload := map[string]any{
		"model":             modelID,
		"input":             prompt.User,
		"max_output_tokens": opts.maxTokens,
	}
	if strings.TrimSpace(prompt.System) != "" {
		payload["instructions"] = prompt.System
	}
	if opts.sendTemp {
		payload["temperature"] = opts.temp
	}
	if opts.disableThinking {
		payload["reasoning"] = map[string]string{"effort": "minimal"}
	}
	headers := map[string]string{}
	if apiKey != "" {
		headers["Authorization"] = "Bearer " + apiKey
	}
	if trace != "" {
		headers["traceparent"] = trace
	}
	respBytes, status, retryAfter, err := doJSONRequest(ctx, http.MethodPost, endpoint, headers, payload, 90*time.Second)
	if err != nil {
		return chatUsageResult{}, err
	}
	if status != http.StatusOK {
		return chatUsageResult{}, classifyHTTPFailureWithKey(status, retryAfter, respBytes, false, apiKey)
	}
	out, err := extractOpenAIResponsesWithUsage(respBytes, utf8.RuneCountInString(source))
	if err != nil {
		return chatUsageResult{}, err
	}
	if !opts.skipSegmentValidation {
		base := opts.baseMatcher
		if base == nil {
			base = getStaticTermMatcher(opts.protectedTerms)
		}
		if looksLikeNonTranslationWithExtra(source, out.text, opts.targetLang, base, opts.extraKeep) {
			return chatUsageResult{}, newNonTranslationErrorWithExtra(source, out.text, opts.targetLang, base, opts.extraKeep, out, opts.isLocal)
		}
		if !validTranslatedSegmentPlaceholders(source, out.text) {
			return chatUsageResult{}, errors.New("invalid_response")
		}
	}
	return out, nil
}

func extractOpenAIResponsesWithUsage(body []byte, sourceChars int) (chatUsageResult, error) {
	var parsed struct {
		OutputText string `json:"output_text"`
		Output     []struct {
			Type    string `json:"type"`
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"output"`
		Usage *struct {
			InputTokens        int64 `json:"input_tokens"`
			OutputTokens       int64 `json:"output_tokens"`
			InputTokensDetails *struct {
				CachedTokens int64 `json:"cached_tokens"`
			} `json:"input_tokens_details"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return chatUsageResult{}, errors.New("invalid_response")
	}
	var b strings.Builder
	for _, out := range parsed.Output {
		for _, c := range out.Content {
			if c.Text != "" && (c.Type == "" || c.Type == "output_text" || c.Type == "text") {
				b.WriteString(c.Text)
			}
		}
	}
	txt := stripWrappedSourceDelimiters(stripCodeFences(b.String()))
	if txt == "" {
		txt = stripWrappedSourceDelimiters(stripCodeFences(parsed.OutputText))
	}
	if txt == "" {
		return chatUsageResult{}, errors.New("empty_response")
	}
	res := chatUsageResult{text: txt}
	if parsed.Usage != nil {
		res.promptTokens = parsed.Usage.InputTokens
		res.completionTokens = parsed.Usage.OutputTokens
		if parsed.Usage.InputTokensDetails != nil && parsed.Usage.InputTokensDetails.CachedTokens > 0 {
			res.cacheReadInputTokens = parsed.Usage.InputTokensDetails.CachedTokens
			slog.Debug("llm.prompt_cache", "provider", "openai_responses", "cacheReadInputTokens", res.cacheReadInputTokens)
		}
	}
	fillEstimatedUsage(&res, sourceChars)
	return res, nil
}

func fetchOpenAIModels(ctx context.Context, endpoint, apiKey string) ([]ChannelModelItem, error) {
	headers := map[string]string{}
	if apiKey != "" {
		headers["Authorization"] = "Bearer " + apiKey
	}
	respBytes, status, retryAfter, err := doJSONRequest(ctx, http.MethodGet, endpoint, headers, nil, 30*time.Second)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, classifyHTTPFailureWithKey(status, retryAfter, respBytes, false, apiKey)
	}
	var parsed struct {
		Data []struct {
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
			Name        string `json:"name"`
		} `json:"data"`
	}
	if err := json.Unmarshal(respBytes, &parsed); err != nil || parsed.Data == nil {
		return nil, &protocolHTTPError{Code: "invalid_response", StatusCode: status}
	}
	items := make([]ChannelModelItem, 0, len(parsed.Data))
	for _, m := range parsed.Data {
		id := strings.TrimSpace(m.ID)
		if id == "" {
			continue
		}
		label := strings.TrimSpace(m.DisplayName)
		if label == "" {
			label = strings.TrimSpace(m.Name)
		}
		if label == "" {
			label = id
		}
		items = append(items, ChannelModelItem{ID: id, Label: label, Status: "untested"})
	}
	return items, nil
}
