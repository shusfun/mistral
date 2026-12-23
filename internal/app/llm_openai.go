package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

func callOpenAIChat(ctx context.Context, endpoint, apiKey, modelID, prompt, source, trace string, temp float64, maxTokens int, isLocal bool) (chatUsageResult, error) {
	payload := map[string]any{
		"model": modelID,
		"messages": []map[string]string{
			{"role": "user", "content": prompt},
		},
		"temperature": temp,
		"stream":      false,
	}
	if maxTokens > 0 {
		payload["max_tokens"] = maxTokens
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
		if isLocal && err.Error() == "cloud_connection_failed" {
			return chatUsageResult{}, errors.New("engine_connection_failed")
		}
		return chatUsageResult{}, err
	}
	if status != http.StatusOK {
		return chatUsageResult{}, classifyHTTPFailureWithKey(status, retryAfter, respBytes, isLocal, apiKey)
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

func callOpenAIResponses(ctx context.Context, endpoint, apiKey, modelID, prompt, source, trace string, temp float64, maxTokens int, disableThinking bool) (chatUsageResult, error) {
	send := func(withReasoning bool) ([]byte, int, string, error) {
		payload := map[string]any{
			"model":             modelID,
			"input":             prompt,
			"temperature":       temp,
			"max_output_tokens": maxTokens,
		}
		if withReasoning {
			payload["reasoning"] = map[string]string{"effort": "minimal"}
		}
		headers := map[string]string{}
		if apiKey != "" {
			headers["Authorization"] = "Bearer " + apiKey
		}
		if trace != "" {
			headers["traceparent"] = trace
		}
		return doJSONRequest(ctx, http.MethodPost, endpoint, headers, payload, 90*time.Second)
	}

	respBytes, status, retryAfter, err := send(disableThinking)
	if err != nil {
		return chatUsageResult{}, err
	}
	// If the server explicitly rejects reasoning/thinking with 400, retry once without it.
	if status == http.StatusBadRequest && disableThinking && isThinkingParamUnsupported(respBytes) {
		respBytes, status, retryAfter, err = send(false)
		if err != nil {
			return chatUsageResult{}, err
		}
	}
	if status != http.StatusOK {
		return chatUsageResult{}, classifyHTTPFailureWithKey(status, retryAfter, respBytes, false, apiKey)
	}
	out, err := extractOpenAIResponsesWithUsage(respBytes, utf8.RuneCountInString(source))
	if err != nil {
		return chatUsageResult{}, err
	}
	if !ValidTranslatedSegment(source, out.text) {
		return chatUsageResult{}, errors.New("invalid_response")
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
			InputTokens  int64 `json:"input_tokens"`
			OutputTokens int64 `json:"output_tokens"`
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
	txt := stripCodeFences(b.String())
	if txt == "" {
		txt = stripCodeFences(parsed.OutputText)
	}
	if txt == "" {
		return chatUsageResult{}, errors.New("empty_response")
	}
	res := chatUsageResult{text: txt}
	if parsed.Usage != nil {
		res.promptTokens = parsed.Usage.InputTokens
		res.completionTokens = parsed.Usage.OutputTokens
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
