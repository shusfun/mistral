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
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const errorDetailMaxRunes = 200

var (
	geminiModelPathRe   = regexp.MustCompile(`(?i)/models/[^/]+:(?:stream)?generatecontent$`)
	versionedBasePathRe = regexp.MustCompile(`(?i)(?:^|/)v\d+(?:alpha|beta)?(?:/|$)`)
)

type protocolAttempt struct {
	Protocol string `json:"protocol"`
	Error    string `json:"error"`
}

type probeAggregateError struct {
	err      error
	attempts []protocolAttempt
}

func (e *probeAggregateError) Error() string {
	if e.err != nil {
		return e.err.Error()
	}
	return "operation_failed"
}

func (e *probeAggregateError) Unwrap() error {
	return e.err
}

func truncateRunes(s string, max int) string {
	if max <= 0 || utf8.RuneCountInString(s) <= max {
		return s
	}
	runes := []rune(s)
	return string(runes[:max])
}

func formatErrorDetail(raw, secret string) string {
	return truncateRunes(strings.TrimSpace(scrubSecret(raw, secret)), errorDetailMaxRunes)
}

func isModelNotFoundError(snippet string) bool {
	lower := strings.ToLower(snippet)
	for _, kw := range []string{
		"unknown model",
		"model_not_found",
		"model not found",
		"model does not exist",
		"no such model",
		"invalid model",
		"unsupported model",
		"does not exist or you do not have access",
	} {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	if strings.Contains(lower, "model") && (strings.Contains(lower, "does not exist") || strings.Contains(lower, "not exist") || strings.Contains(lower, "not found")) {
		return true
	}
	return false
}

func isThinkingParamUnsupported(body []byte) bool {
	lower := strings.ToLower(string(body))
	if !strings.Contains(lower, "reasoning") && !strings.Contains(lower, "thinking") {
		return false
	}
	for _, kw := range []string{
		"unsupported",
		"not supported",
		"unknown",
		"unrecognized",
		"invalid",
		"unexpected",
		"not allowed",
		"extra",
	} {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

func probeErrorPriority(err error) int {
	var pe *protocolHTTPError
	if errors.As(err, &pe) {
		switch {
		case pe.StatusCode == http.StatusUnauthorized || pe.StatusCode == http.StatusForbidden || pe.StatusCode == http.StatusBadRequest:
			return 40
		case pe.StatusCode >= http.StatusInternalServerError:
			return 30
		case pe.StatusCode == http.StatusNotFound || pe.StatusCode == http.StatusMethodNotAllowed:
			return 20
		default:
			return 15
		}
	}
	return 10
}

func selectPrimaryProbeError(errs []error) error {
	var best error
	bestPrio := -1
	for _, err := range errs {
		if err == nil {
			continue
		}
		prio := probeErrorPriority(err)
		if prio > bestPrio {
			best = err
			bestPrio = prio
		}
	}
	return best
}

// routeErrorPriority ranks route errors for user-facing failure reporting (aligned with ADR 0012):
// skipped/uninstalled reasons stay lowest so real upstream/runtime errors are never masked.
func routeErrorPriority(err error) int {
	if err == nil {
		return -1
	}
	var pe *protocolHTTPError
	if errors.As(err, &pe) {
		switch {
		case pe.StatusCode == http.StatusUnauthorized || pe.StatusCode == http.StatusForbidden || pe.StatusCode == http.StatusBadRequest || pe.StatusCode == http.StatusTooManyRequests || pe.StatusCode >= http.StatusInternalServerError:
			return 50
		case pe.StatusCode == http.StatusNotFound || pe.StatusCode == http.StatusMethodNotAllowed:
			return 40
		case pe.StatusCode > 0:
			return 35
		}
	}
	switch err.Error() {
	case "", "no_available_route", "local_route_disabled", "route_unavailable":
		return 5
	case "install_engine_and_model_first", "engine_missing", "model_not_installed", "deployment_unknown":
		return 10
	case "cancelled":
		return 15
	case "cloud_image_confirmation_required":
		return 20
	case "cloud_auth_rejected", "deepl_auth_rejected", "cloud_key_required", "deepl_key_required", "deepl_unsupported_lang", "cloud_rate_limited", "invalid_endpoint", "model_required", "unsupported_protocol":
		return 50
	case "cloud_connection_failed", "engine_connection_failed", "engine_inference_failed", "engine_exited", "runtime_cooldown":
		return 40
	default:
		return 25
	}
}

func extractProbeAttempts(err error) []protocolAttempt {
	var agg *probeAggregateError
	if errors.As(err, &agg) && len(agg.attempts) > 0 {
		out := make([]protocolAttempt, len(agg.attempts))
		copy(out, agg.attempts)
		return out
	}
	return nil
}

func routeErrorDetail(err error, secret string) string {
	var pe *protocolHTTPError
	if errors.As(err, &pe) && pe.BodySnippet != "" {
		return formatErrorDetail(pe.BodySnippet, secret)
	}
	return ""
}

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
	if isModelNotFoundError(e.BodySnippet) {
		return false
	}
	if e.StatusCode == http.StatusUnauthorized || e.StatusCode == http.StatusForbidden {
		return true
	}
	if e.StatusCode == http.StatusNotFound || e.StatusCode == http.StatusMethodNotAllowed {
		return true
	}
	if e.StatusCode == http.StatusBadRequest {
		lower := strings.ToLower(e.BodySnippet)
		for _, kw := range []string{
			"unsupported",
			"not found",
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
	return classifyHTTPFailureWithKey(status, retryAfterHeader, body, isLocal, "")
}

func classifyHTTPFailureWithKey(status int, retryAfterHeader string, body []byte, isLocal bool, apiKey string) *protocolHTTPError {
	err := &protocolHTTPError{
		StatusCode:  status,
		RetryAfter:  parseRetryAfter(retryAfterHeader, time.Now().UTC()),
		BodySnippet: formatErrorDetail(string(body), apiKey),
	}
	switch {
	case isLocal && status >= http.StatusInternalServerError:
		err.Code = "engine_inference_failed"
		err.Transient = true
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		if !isLocal && strings.TrimSpace(apiKey) != "" {
			err.Code = "cloud_auth_rejected"
		} else {
			err.Code = "cloud_key_required"
		}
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

// NormalizeLLMBaseURL strips trailing slashes, known endpoint suffixes, and full
// Gemini generateContent paths, while preserving explicit versioned base paths
// such as /v1beta/openai, /api/v3, or /api/paas/v4.
// Only https is allowed (plus http on loopback hosts).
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
	p := strings.TrimRight(u.Path, "/")
	if loc := geminiModelPathRe.FindStringIndex(p); loc != nil && loc[1] == len(p) {
		p = p[:loc[0]]
	}
	suffixes := []string{
		"/v1/chat/completions",
		"/chat/completions",
		"/v1/responses",
		"/responses",
		"/v1/messages",
		"/messages",
		"/v1beta/models",
		"/v1/models",
		"/models",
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

func hasVersionedBasePath(baseURL string) bool {
	u, err := url.Parse(baseURL)
	if err != nil || u.Path == "" {
		return false
	}
	return versionedBasePathRe.MatchString(u.Path)
}

func buildLLMEndpoint(baseURL, proto, modelID string) string {
	versioned := hasVersionedBasePath(baseURL)
	switch proto {
	case "openai_chat":
		if versioned {
			return baseURL + "/chat/completions"
		}
		return baseURL + "/v1/chat/completions"
	case "openai_responses":
		if versioned {
			return baseURL + "/responses"
		}
		return baseURL + "/v1/responses"
	case "anthropic":
		if versioned {
			return baseURL + "/messages"
		}
		return baseURL + "/v1/messages"
	case "gemini":
		if versioned {
			return baseURL + "/models/" + url.PathEscape(modelID) + ":generateContent"
		}
		return baseURL + "/v1beta/models/" + url.PathEscape(modelID) + ":generateContent"
	default:
		return ""
	}
}

func buildLLMModelsEndpoint(baseURL, kind string) string {
	versioned := hasVersionedBasePath(baseURL)
	switch kind {
	case "openai", "anthropic":
		if versioned {
			return baseURL + "/models"
		}
		return baseURL + "/v1/models"
	case "gemini":
		if versioned {
			return baseURL + "/models"
		}
		return baseURL + "/v1beta/models"
	default:
		return ""
	}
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
		return callOpenAIChat(ctx, buildLLMEndpoint(baseURL, proto, modelID), apiKey, modelID, prompt, source, trace, temp, maxTokens, false)
	case "openai_responses":
		return callOpenAIResponses(ctx, buildLLMEndpoint(baseURL, proto, modelID), apiKey, modelID, prompt, source, trace, temp, maxTokens, params.DisableThinking)
	case "anthropic":
		return callAnthropicMessages(ctx, buildLLMEndpoint(baseURL, proto, modelID), apiKey, modelID, prompt, source, trace, temp, maxTokens)
	case "gemini":
		return callGeminiGenerate(ctx, buildLLMEndpoint(baseURL, proto, modelID), apiKey, prompt, source, trace, temp, maxTokens, params.DisableThinking)
	default:
		return chatUsageResult{}, &protocolHTTPError{Code: "unsupported_protocol", Permanent: true}
	}
}

func (a *App) callLLMChannelWithProbe(ctx context.Context, ch Channel, modelID, source, targetLang, trace string) (chatUsageResult, string, error) {
	return a.callLLMChannelWithProbeOpts(ctx, ch, modelID, source, targetLang, trace, true)
}

func (a *App) callLLMChannelWithProbeOpts(ctx context.Context, ch Channel, modelID, source, targetLang, trace string, persistDetected bool) (chatUsageResult, string, error) {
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

	protoCfg := normalizedProtocolOrAuto(ch.Protocol)
	isAuto := protoCfg == "auto"
	candidates := protocolProbeOrder(ch, modelID)
	var errs []error
	var attempts []protocolAttempt
	for idx, proto := range candidates {
		res, callErr := callLLMProtocolOnce(ctx, proto, baseURL, apiKey, modelID, source, targetLang, trace, ch.Params)
		if callErr == nil {
			if isAuto && persistDetected {
				a.recordDetectedProtocolFor(ch, modelID, proto)
			}
			return res, proto, nil
		}
		if ctx.Err() != nil {
			return chatUsageResult{}, "", errors.New("cancelled")
		}
		errs = append(errs, callErr)
		attempts = append(attempts, protocolAttempt{
			Protocol: proto,
			Error:    scrubSecret(callErr.Error(), apiKey),
		})
		var httpErr *protocolHTTPError
		if !isAuto || !errors.As(callErr, &httpErr) || !httpErr.shouldFallbackProtocol() || idx+1 == len(candidates) {
			break
		}
	}
	if len(errs) == 0 {
		return chatUsageResult{}, "", errors.New("operation_failed")
	}
	if !isAuto {
		return chatUsageResult{}, "", errs[0]
	}
	primary := selectPrimaryProbeError(errs)
	if primary == nil {
		primary = errors.New("operation_failed")
	}
	return chatUsageResult{}, "", &probeAggregateError{err: primary, attempts: attempts}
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

	var errs []error
	var attempts []protocolAttempt
	for _, kind := range tryOrder {
		var items []ChannelModelItem
		var fetchErr error
		switch kind {
		case "openai":
			items, fetchErr = fetchOpenAIModels(ctx, buildLLMModelsEndpoint(baseURL, kind), apiKey)
		case "anthropic":
			items, fetchErr = fetchAnthropicModels(ctx, buildLLMModelsEndpoint(baseURL, kind), apiKey)
		case "gemini":
			items, fetchErr = fetchGeminiModels(ctx, buildLLMModelsEndpoint(baseURL, kind), apiKey)
		}
		if fetchErr == nil {
			return items, nil
		}
		if ctx.Err() != nil {
			return nil, errors.New("cancelled")
		}
		errs = append(errs, fetchErr)
		attempts = append(attempts, protocolAttempt{
			Protocol: kind,
			Error:    scrubSecret(fetchErr.Error(), apiKey),
		})
		if proto != "auto" {
			return nil, fetchErr
		}
	}
	if len(errs) == 0 {
		return nil, errors.New("models_fetch_failed")
	}
	primary := selectPrimaryProbeError(errs)
	if primary == nil {
		primary = errors.New("models_fetch_failed")
	}
	return nil, &probeAggregateError{err: primary, attempts: attempts}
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
	case "cloud_key_required", "cloud_auth_rejected", "deepl_key_required", "deepl_auth_rejected", "deepl_unsupported_lang", "cloud_not_configured", "invalid_endpoint", "model_required", "unsupported_protocol":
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
	if err == nil || err.Error() == "cancelled" || err.Error() == "invalid_response" || err.Error() == "empty_response" {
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
