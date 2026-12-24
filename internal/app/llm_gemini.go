package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

func callGeminiGenerate(ctx context.Context, endpoint, apiKey string, prompt TranslationPrompt, source, trace string, opts llmCallOptions) (chatUsageResult, error) {
	genCfg := map[string]any{
		"maxOutputTokens": opts.maxTokens,
	}
	if opts.sendTemp {
		genCfg["temperature"] = opts.temp
	}
	if opts.disableThinking {
		if opts.useThinkingLevel {
			genCfg["thinkingConfig"] = map[string]string{"thinkingLevel": "LOW"}
		} else {
			genCfg["thinkingConfig"] = map[string]int{"thinkingBudget": 0}
		}
	}
	payload := map[string]any{
		"contents": []map[string]any{
			{
				"parts": []map[string]string{
					{"text": prompt.User},
				},
			},
		},
		"generationConfig": genCfg,
	}
	if strings.TrimSpace(prompt.System) != "" {
		payload["systemInstruction"] = map[string]any{
			"parts": []map[string]string{
				{"text": prompt.System},
			},
		}
	}
	headers := map[string]string{}
	if apiKey != "" {
		headers["x-goog-api-key"] = apiKey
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
	out, err := extractGeminiWithUsage(respBytes, utf8.RuneCountInString(source))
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

func extractGeminiWithUsage(body []byte, sourceChars int) (chatUsageResult, error) {
	var parsed struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text    string `json:"text"`
					Thought bool   `json:"thought"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
		UsageMetadata *struct {
			PromptTokenCount     int64 `json:"promptTokenCount"`
			CandidatesTokenCount int64 `json:"candidatesTokenCount"`
		} `json:"usageMetadata"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return chatUsageResult{}, errors.New("invalid_response")
	}
	if len(parsed.Candidates) == 0 {
		return chatUsageResult{}, errors.New("empty_response")
	}
	var b strings.Builder
	for _, p := range parsed.Candidates[0].Content.Parts {
		if p.Thought {
			continue
		}
		b.WriteString(p.Text)
	}
	txt := stripWrappedSourceDelimiters(stripCodeFences(b.String()))
	if txt == "" {
		return chatUsageResult{}, errors.New("empty_response")
	}
	res := chatUsageResult{text: txt}
	if parsed.UsageMetadata != nil {
		res.promptTokens = parsed.UsageMetadata.PromptTokenCount
		res.completionTokens = parsed.UsageMetadata.CandidatesTokenCount
	}
	fillEstimatedUsage(&res, sourceChars)
	return res, nil
}

func fetchGeminiModels(ctx context.Context, endpoint, apiKey string) ([]ChannelModelItem, error) {
	headers := map[string]string{}
	if apiKey != "" {
		headers["x-goog-api-key"] = apiKey
	}
	respBytes, status, retryAfter, err := doJSONRequest(ctx, http.MethodGet, endpoint, headers, nil, 30*time.Second)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, classifyHTTPFailureWithKey(status, retryAfter, respBytes, false, apiKey)
	}
	var parsed struct {
		Models []struct {
			Name                       string   `json:"name"`
			DisplayName                string   `json:"displayName"`
			SupportedGenerationMethods []string `json:"supportedGenerationMethods"`
		} `json:"models"`
	}
	if err := json.Unmarshal(respBytes, &parsed); err != nil || parsed.Models == nil {
		return nil, &protocolHTTPError{Code: "invalid_response", StatusCode: status}
	}
	items := make([]ChannelModelItem, 0, len(parsed.Models))
	for _, m := range parsed.Models {
		if !slices.Contains(m.SupportedGenerationMethods, "generateContent") {
			continue
		}
		id := strings.TrimPrefix(strings.TrimSpace(m.Name), "models/")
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
