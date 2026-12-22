package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

type protocolHTTPError struct {
	Code        string
	StatusCode  int
	RetryAfter  time.Duration
	BodySnippet string
	Permanent   bool
	Transient   bool
}

func (e *protocolHTTPError) Error() string {
	if e.Code != "" {
		return e.Code
	}
	if e.StatusCode > 0 {
		return fmt.Sprintf("http_%d", e.StatusCode)
	}
	return "operation_failed"
}

func (e *protocolHTTPError) shouldFallbackProtocol() bool {
	if e.StatusCode == http.StatusUnauthorized || e.StatusCode == http.StatusForbidden {
		return false
	}
	if e.StatusCode == http.StatusNotFound || e.StatusCode == http.StatusMethodNotAllowed {
		return true
	}
	if e.StatusCode == http.StatusBadRequest {
		lower := strings.ToLower(e.BodySnippet)
		for _, kw := range []string{
			"unsupported",
			"not found",
			"unknown model",
			"unrecognized",
			"invalid endpoint",
			"no route",
			"does not exist",
			"not supported",
		} {
			if strings.Contains(lower, kw) {
				return true
			}
		}
	}
	return false
}

func classifyHTTPFailure(status int, retryAfterHeader string, body []byte, isLocal bool) *protocolHTTPError {
	snippet := strings.TrimSpace(string(body))
	if len(snippet) > 512 {
		snippet = snippet[:512]
	}
	err := &protocolHTTPError{
		StatusCode:  status,
		RetryAfter:  parseRetryAfter(retryAfterHeader, time.Now().UTC()),
		BodySnippet: snippet,
	}
	switch {
	case isLocal && status >= http.StatusInternalServerError:
		err.Code = "engine_inference_failed"
		err.Transient = true
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		err.Code = "cloud_key_required"
		err.Permanent = true
	case status == http.StatusTooManyRequests:
		err.Code = "cloud_rate_limited"
		err.Transient = true
	case status >= http.StatusInternalServerError:
		err.Code = fmt.Sprintf("http_%d", status)
		err.Transient = true
	default:
		err.Code = fmt.Sprintf("http_%d", status)
	}
	return err
}

func isLoopbackHostname(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "localhost" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

// NormalizeLLMBaseURL strips trailing slashes, API version segments, and known
// endpoint suffixes, and allows only https (plus http on loopback hosts).
func NormalizeLLMBaseURL(raw string) (string, string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", "", errors.New("invalid_endpoint")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" || u.User != nil {
		return "", "", errors.New("invalid_endpoint")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && isLoopbackHostname(u.Hostname())) {
		return "", "", errors.New("invalid_endpoint")
	}
	p := u.Path
	suffixes := []string{
		"/v1/chat/completions",
		"/chat/completions",
		"/v1/responses",
		"/responses",
		"/v1/messages",
		"/messages",
		"/v1beta",
		"/v1",
	}
	for {
		prev := p
		p = strings.TrimRight(p, "/")
		for _, sfx := range suffixes {
			if strings.HasSuffix(strings.ToLower(p), sfx) {
				p = p[:len(p)-len(sfx)]
			}
		}
		p = strings.TrimRight(p, "/")
		if p == prev {
			break
		}
	}
	u.Path = p
	u.RawQuery = ""
	u.Fragment = ""
	return strings.TrimRight(u.String(), "/"), strings.ToLower(u.Host), nil
}

func estimateSourceTokens(source string) int {
	var cjk, other int
	for _, r := range source {
		if unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) || unicode.Is(unicode.Katakana, r) || unicode.Is(unicode.Hangul, r) {
			cjk++
		} else {
			other++
		}
	}
	est := cjk + int(math.Ceil(float64(other)/3.5))
	if est < 1 {
		est = 1
	}
	return est
}

func resolveMaxTokens(param int, source string) int {
	if param > 0 {
		return param
	}
	n := estimateSourceTokens(source)*3 + 256
	if n < 512 {
		return 512
	}
	if n > 8192 {
		return 8192
	}
	return n
}

func stripCodeFences(txt string) string {
	txt = strings.TrimSpace(txt)
	if strings.HasPrefix(txt, "```") && strings.HasSuffix(txt, "```") {
		lines := strings.Split(txt, "\n")
		if len(lines) >= 3 {
			txt = strings.TrimSpace(strings.Join(lines[1:len(lines)-1], "\n"))
		}
	}
	return txt
}

func fillEstimatedUsage(res *chatUsageResult, sourceChars int) {
	if res.promptTokens == 0 && res.completionTokens == 0 {
		outChars := utf8.RuneCountInString(res.text)
		res.promptTokens = int64(math.Ceil(float64(sourceChars) / 3.5))
		res.completionTokens = int64(math.Ceil(float64(outChars) / 3.5))
		res.estimated = true
	}
}

func doJSONRequest(ctx context.Context, method, endpoint string, headers map[string]string, payload any, timeout time.Duration) ([]byte, int, string, error) {
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return nil, 0, "", err
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, bodyReader)
	if err != nil {
		return nil, 0, "", &protocolHTTPError{Code: "invalid_endpoint", Permanent: true}
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		if v != "" {
			req.Header.Set(k, v)
		}
	}
	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, 0, "", errors.New("cancelled")
		}
		return nil, 0, "", &protocolHTTPError{Code: "cloud_connection_failed", Transient: true}
	}
	defer resp.Body.Close()
	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, resp.StatusCode, resp.Header.Get("Retry-After"), &protocolHTTPError{Code: "invalid_response", Transient: true}
	}
	return respBytes, resp.StatusCode, resp.Header.Get("Retry-After"), nil
}

func preferredProtocolForModel(model string) string {
	lower := strings.ToLower(strings.TrimSpace(model))
	switch {
	case strings.HasPrefix(lower, "claude"):
		return "anthropic"
	case strings.HasPrefix(lower, "gemini"):
		return "gemini"
	default:
		return "openai_chat"
	}
}

func protocolProbeOrder(ch Channel, model string) []string {
	proto, ok := normalizeChannelProtocol(ch.Protocol)
	if !ok {
		proto = "auto"
	}
	if proto != "auto" {
		return []string{proto}
	}
	var order []string
	seen := map[string]bool{}
	add := func(p string) {
		if validChannelProtocol(p) && p != "auto" && !seen[p] {
			seen[p] = true
			order = append(order, p)
		}
	}
	if ch.Detected != nil {
		if d := ch.Detected[model]; d != "" && d != "auto" {
			add(d)
		}
	}
	add(preferredProtocolForModel(model))
	for _, p := range []string{"openai_chat", "openai_responses", "anthropic", "gemini"} {
		add(p)
	}
	return order
}

func callLLMProtocolOnce(ctx context.Context, proto, baseURL, apiKey, modelID, source, targetLang, trace string, params ChannelParams) (chatUsageResult, error) {
	prompt, err := BuildTranslationPrompt(modelID, []string{source}, targetLang)
	if err != nil {
		return chatUsageResult{}, err
	}
	maxTokens := resolveMaxTokens(params.MaxTokens, source)
	temp := params.Temperature
	if temp < 0 {
		temp = 0
	}
	switch proto {
	case "openai_chat":
		return callOpenAIChat(ctx, baseURL+"/v1/chat/completions", apiKey, modelID, prompt, source, trace, temp, maxTokens, false)
	case "openai_responses":
		return callOpenAIResponses(ctx, baseURL+"/v1/responses", apiKey, modelID, prompt, source, trace, temp, maxTokens, params.DisableThinking)
	case "anthropic":
		return callAnthropicMessages(ctx, baseURL+"/v1/messages", apiKey, modelID, prompt, source, trace, temp, maxTokens)
	case "gemini":
		ep := baseURL + "/v1beta/models/" + url.PathEscape(modelID) + ":generateContent"
		return callGeminiGenerate(ctx, ep, apiKey, prompt, source, trace, temp, maxTokens, params.DisableThinking)
	default:
		return chatUsageResult{}, &protocolHTTPError{Code: "unsupported_protocol", Permanent: true}
	}
}

func (a *App) callLLMChannelWithProbe(ctx context.Context, ch Channel, modelID, source, targetLang, trace string) (chatUsageResult, string, error) {
	baseURL, _, err := NormalizeLLMBaseURL(ch.BaseURL)
	if err != nil {
		return chatUsageResult{}, "", &protocolHTTPError{Code: "invalid_endpoint", Permanent: true}
	}
	modelID = strings.TrimSpace(modelID)
	if modelID == "" {
		return chatUsageResult{}, "", &protocolHTTPError{Code: "model_required", Permanent: true}
	}
	apiKey := strings.TrimSpace(ch.APIKey)
	if apiKey == "" {
		return chatUsageResult{}, "", &protocolHTTPError{Code: "cloud_key_required", Permanent: true}
	}

	candidates := protocolProbeOrder(ch, modelID)
	var lastErr error
	for idx, proto := range candidates {
		res, callErr := callLLMProtocolOnce(ctx, proto, baseURL, apiKey, modelID, source, targetLang, trace, ch.Params)
		if callErr == nil {
			if ch.Protocol == "" || ch.Protocol == "auto" {
				a.recordDetectedProtocol(ch.ID, modelID, proto)
			}
			return res, proto, nil
		}
		lastErr = callErr
		var httpErr *protocolHTTPError
		if !errors.As(callErr, &httpErr) || !httpErr.shouldFallbackProtocol() || idx+1 == len(candidates) {
			return chatUsageResult{}, proto, callErr
		}
	}
	if lastErr == nil {
		lastErr = errors.New("operation_failed")
	}
	return chatUsageResult{}, "", lastErr
}

func fetchChannelModels(ctx context.Context, ch Channel) ([]ChannelModelItem, error) {
	baseURL, _, err := NormalizeLLMBaseURL(ch.BaseURL)
	if err != nil {
		return nil, &protocolHTTPError{Code: "invalid_endpoint", Permanent: true}
	}
	apiKey := strings.TrimSpace(ch.APIKey)
	proto, ok := normalizeChannelProtocol(ch.Protocol)
	if !ok {
		proto = "auto"
	}

	tryOrder := []string{}
	switch proto {
	case "openai_chat", "openai_responses":
		tryOrder = []string{"openai"}
	case "anthropic":
		tryOrder = []string{"anthropic"}
	case "gemini":
		tryOrder = []string{"gemini"}
	default:
		hint := preferredProtocolForModel(ch.Model)
		if hint == "anthropic" {
			tryOrder = []string{"anthropic", "openai", "gemini"}
		} else if hint == "gemini" {
			tryOrder = []string{"gemini", "openai", "anthropic"}
		} else {
			tryOrder = []string{"openai", "anthropic", "gemini"}
		}
	}

	var lastErr error
	for _, kind := range tryOrder {
		var items []ChannelModelItem
		var fetchErr error
		switch kind {
		case "openai":
			items, fetchErr = fetchOpenAIModels(ctx, baseURL+"/v1/models", apiKey)
		case "anthropic":
			items, fetchErr = fetchAnthropicModels(ctx, baseURL+"/v1/models", apiKey)
		case "gemini":
			items, fetchErr = fetchGeminiModels(ctx, baseURL+"/v1beta/models", apiKey)
		}
		if fetchErr == nil {
			return items, nil
		}
		lastErr = fetchErr
		var httpErr *protocolHTTPError
		if !errors.As(fetchErr, &httpErr) || httpErr.StatusCode == 401 || httpErr.StatusCode == 403 {
			// For auto mode, auth errors might mean wrong auth header format (x-api-key vs Bearer vs x-goog-api-key) ONLY when not explicit.
			if proto != "auto" {
				return nil, fetchErr
			}
		}
	}
	if lastErr == nil {
		lastErr = errors.New("models_fetch_failed")
	}
	return nil, lastErr
}

func isPermanentRouteError(err error) bool {
	if err == nil {
		return false
	}
	var pe *protocolHTTPError
	if errors.As(err, &pe) {
		return pe.Permanent
	}
	switch err.Error() {
	case "cloud_key_required", "deepl_key_required", "cloud_not_configured", "invalid_endpoint", "model_required", "unsupported_protocol":
		return true
	}
	return false
}

func routeErrorRetryAfter(err error) time.Duration {
	var pe *protocolHTTPError
	if errors.As(err, &pe) {
		return pe.RetryAfter
	}
	return 0
}

func isTransientRouteError(err error) bool {
	if err == nil || err.Error() == "cancelled" || err.Error() == "invalid_response" || err.Error() == "empty_response" || err.Error() == "DAILY_QUOTA_REACHED" {
		return false
	}
	var pe *protocolHTTPError
	if errors.As(err, &pe) {
		return pe.Transient
	}
	switch err.Error() {
	case "cloud_rate_limited", "cloud_connection_failed", "engine_connection_failed", "engine_inference_failed":
		return true
	}
	return false
}
