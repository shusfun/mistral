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

const anthropicAPIVersion = "2023-06-01"

func callAnthropicMessages(ctx context.Context, endpoint, apiKey, modelID string, prompt TranslationPrompt, source, trace string, opts llmCallOptions) (chatUsageResult, error) {
	payload := map[string]any{
		"model":      modelID,
		"max_tokens": opts.maxTokens,
		"messages": []map[string]string{
			{"role": "user", "content": prompt.User},
		},
	}
	if strings.TrimSpace(prompt.System) != "" {
		payload["system"] = []map[string]string{
			{"type": "text", "text": prompt.System},
		}
	}
	if opts.sendTemp {
		payload["temperature"] = opts.temp
	}
	headers := map[string]string{
		"anthropic-version": anthropicAPIVersion,
	}
	if apiKey != "" {
		headers["x-api-key"] = apiKey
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
	out, err := extractAnthropicMessagesWithUsage(respBytes, utf8.RuneCountInString(source))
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

func extractAnthropicMessagesWithUsage(body []byte, sourceChars int) (chatUsageResult, error) {
	var parsed struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Usage *struct {
			InputTokens              int64 `json:"input_tokens"`
			OutputTokens             int64 `json:"output_tokens"`
			CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
			CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return chatUsageResult{}, errors.New("invalid_response")
	}
	var b strings.Builder
	for _, c := range parsed.Content {
		if c.Type == "text" && c.Text != "" {
			b.WriteString(c.Text)
		}
	}
	txt := stripWrappedSourceDelimiters(stripCodeFences(b.String()))
	if txt == "" {
		return chatUsageResult{}, errors.New("empty_response")
	}
	res := chatUsageResult{text: txt}
	if parsed.Usage != nil {
		res.promptTokens = parsed.Usage.InputTokens
		res.completionTokens = parsed.Usage.OutputTokens
		res.cacheReadInputTokens = parsed.Usage.CacheReadInputTokens
		res.cacheCreationInputTokens = parsed.Usage.CacheCreationInputTokens
		if res.cacheReadInputTokens > 0 || res.cacheCreationInputTokens > 0 {
			slog.Debug("llm.prompt_cache", "provider", "anthropic", "cacheReadInputTokens", res.cacheReadInputTokens, "cacheCreationInputTokens", res.cacheCreationInputTokens)
		}
	}
	fillEstimatedUsage(&res, sourceChars)
	return res, nil
}

func fetchAnthropicModels(ctx context.Context, endpoint, apiKey string) ([]ChannelModelItem, error) {
	headers := map[string]string{
		"anthropic-version": anthropicAPIVersion,
	}
	if apiKey != "" {
		headers["x-api-key"] = apiKey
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
			label = id
		}
		items = append(items, ChannelModelItem{ID: id, Label: label, Status: "untested"})
	}
	return items, nil
}
