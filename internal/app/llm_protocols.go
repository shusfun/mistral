package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	errorDetailMaxRunes      = 200
	maxUpstreamResponseBytes = 4 << 20
)

var (
	sharedTransportOnce sync.Once
	sharedTransport     *http.Transport
)

func sharedUpstreamTransport() *http.Transport {
	sharedTransportOnce.Do(func() {
		sharedTransport = &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			DialContext:           (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
			ForceAttemptHTTP2:     true,
			MaxIdleConns:          128,
			MaxIdleConnsPerHost:   32,
			MaxConnsPerHost:       64,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ExpectContinueTimeout: 1 * time.Second,
		}
	})
	return sharedTransport
}

func newUpstreamHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Transport: sharedUpstreamTransport(),
		Timeout:   timeout,
	}
}

func isTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func classifyUpstreamTransportError(ctx context.Context, err error) error {
	if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
		return errors.New("cancelled")
	}
	if (ctx != nil && errors.Is(ctx.Err(), context.DeadlineExceeded)) || isTimeoutError(err) {
		return &protocolHTTPError{Code: "cloud_timeout", Transient: true}
	}
	if ctx != nil && ctx.Err() != nil {
		return errors.New("cancelled")
	}
	return &protocolHTTPError{Code: "cloud_connection_failed", Transient: true}
}

func readUpstreamBody(r io.Reader) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, maxUpstreamResponseBytes+1))
	if err != nil {
		return nil, &protocolHTTPError{Code: "invalid_response", Transient: true}
	}
	if len(data) > maxUpstreamResponseBytes {
		return nil, &protocolHTTPError{Code: "cloud_response_truncated", Transient: true}
	}
	return data, nil
}

var (
	geminiModelPathRe   = regexp.MustCompile(`(?i)/models/[^/]+:(?:stream)?generatecontent$`)
	versionedBasePathRe = regexp.MustCompile(`(?i)(?:^|/)v\d+(?:alpha|beta)?(?:/|$)`)
	htmlTitleRe         = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	htmlDropBlockRe     = regexp.MustCompile(`(?is)<(?:script|style)[^>]*>.*?</(?:script|style)>`)
	htmlBlockBreakRe    = regexp.MustCompile(`(?i)</?(?:p|div|h[1-6]|br|li|tr|section|article|header|footer|center)[^>]*>`)
	htmlTagRe           = regexp.MustCompile(`(?s)<[^>]*>`)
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

func jsonStringField(m map[string]any, key string) string {
	v, ok := m[key]
	if !ok || v == nil {
		return ""
	}
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(s)
}

func looksLikeHTML(s string) bool {
	lower := strings.ToLower(strings.TrimSpace(s))
	if strings.HasPrefix(lower, "<!doctype html") || strings.HasPrefix(lower, "<html") {
		return true
	}
	return strings.Contains(lower, "<title") || strings.Contains(lower, "<body") || strings.Contains(lower, "<head")
}

func extractHTMLHumanText(s string) string {
	if m := htmlTitleRe.FindStringSubmatch(s); len(m) == 2 {
		t := htmlTagRe.ReplaceAllString(m[1], " ")
		t = strings.Join(strings.Fields(html.UnescapeString(t)), " ")
		if t != "" {
			return t
		}
	}
	cleaned := htmlDropBlockRe.ReplaceAllString(s, "\n")
	cleaned = htmlBlockBreakRe.ReplaceAllString(cleaned, "\n")
	cleaned = htmlTagRe.ReplaceAllString(cleaned, " ")
	cleaned = html.UnescapeString(cleaned)
	for _, line := range strings.Split(cleaned, "\n") {
		trimmed := strings.Join(strings.Fields(line), " ")
		if trimmed != "" {
			return trimmed
		}
	}
	return ""
}

// extractHumanErrorText pulls human-readable text out of upstream JSON/HTML bodies
// so detail fields never expose raw JSON or HTML markup (V2-common E2).
func extractHumanErrorText(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "{") {
		var obj map[string]any
		if err := json.Unmarshal([]byte(trimmed), &obj); err == nil && obj != nil {
			if errObj, ok := obj["error"].(map[string]any); ok {
				if msg := jsonStringField(errObj, "message"); msg != "" {
					return msg
				}
			}
			if msg := jsonStringField(obj, "message"); msg != "" {
				return msg
			}
			if msg := jsonStringField(obj, "error"); msg != "" {
				return msg
			}
			if msg := jsonStringField(obj, "detail"); msg != "" {
				return msg
			}
			if msg := jsonStringField(obj, "error_description"); msg != "" {
				return msg
			}
			return ""
		}
	}
	if looksLikeHTML(trimmed) {
		return extractHTMLHumanText(trimmed)
	}
	return trimmed
}

// extractErrorMatchText builds a lowercase search string combining JSON message, param,
// code, type, status, and detail fields for error classification and parameter adaptation.
func extractErrorMatchText(body []byte) string {
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "{") {
		var obj map[string]any
		if err := json.Unmarshal([]byte(trimmed), &obj); err == nil && obj != nil {
			var parts []string
			add := func(s string) {
				if s = strings.TrimSpace(s); s != "" {
					parts = append(parts, s)
				}
			}
			if errObj, ok := obj["error"].(map[string]any); ok {
				for _, k := range []string{"message", "param", "code", "type", "status"} {
					add(jsonStringField(errObj, k))
				}
			}
			for _, k := range []string{"message", "error", "detail", "error_description", "param", "code", "type", "status"} {
				add(jsonStringField(obj, k))
			}
			if len(parts) > 0 {
				return strings.ToLower(strings.Join(parts, " "))
			}
		}
	}
	if looksLikeHTML(trimmed) {
		return strings.ToLower(extractHTMLHumanText(trimmed))
	}
	return strings.ToLower(truncateRunes(trimmed, 1024))
}

func formatErrorDetail(raw, secret string) string {
	extracted := extractHumanErrorText(raw)
	if extracted == "" {
		return ""
	}
	return truncateRunes(strings.TrimSpace(scrubSecret(extracted, secret)), errorDetailMaxRunes)
}

func containsAny(s string, substrs ...string) bool {
	for _, kw := range substrs {
		if strings.Contains(s, kw) {
			return true
		}
	}
	return false
}

func isQuotaExhaustedError(status int, match string) bool {
	if status == http.StatusPaymentRequired {
		return true
	}
	lower := strings.ToLower(match)
	if containsAny(lower,
		"insufficient_quota",
		"insufficient_balance",
		"insufficient balance",
		"insufficient credit",
		"insufficient funds",
		"exceeded your current quota",
		"credit balance",
		"balance is too low",
		"no balance",
		"quota exceeded",
		"quota exhausted",
		"billing_hard_limit",
		"余额不足",
		"额度不足",
	) {
		return true
	}
	if status != http.StatusTooManyRequests {
		if containsAny(lower, "quota", "balance") {
			return true
		}
		if strings.Contains(lower, "insufficient") && !strings.Contains(lower, "insufficient_scope") {
			return true
		}
	}
	return false
}

func isUpstreamForbidden403(match string) bool {
	lower := strings.ToLower(match)
	if containsAny(lower,
		"invalid api key",
		"incorrect api key",
		"invalid x-api-key",
		"bad key",
		"bad deepl key",
		"invalid key",
		"authentication_error",
		"api key not valid",
		"api_key_invalid",
	) {
		return false
	}
	return containsAny(lower,
		"not allowed to use",
		"permission",
		"access denied",
		"upstream_error",
		"contact administrator",
		"region",
		"country",
		"location is not supported",
		"not available in your",
		"waf",
		"blocked by",
		"model_not_allowed",
		"no access to model",
		"does not have access",
		"do not have access",
	)
}

func isUpstreamForbidden5xx(match string) bool {
	lower := strings.ToLower(match)
	return containsAny(lower,
		"upstream_error",
		"upstream access forbidden",
		"forbidden",
		"access denied",
		"contact administrator",
		"permission",
	)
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

func isTemperatureUnsupportedMessage(lower string) bool {
	return strings.Contains(lower, "temperature") && containsAny(lower,
		"deprecated",
		"not support",
		"unsupported",
		"non-default",
		"only the default",
		"does not accept",
		"not allowed",
		"unknown",
		"unrecognized",
		"invalid",
	)
}

func isMaxTokensUnsupportedMessage(lower string) bool {
	return strings.Contains(lower, "max_tokens") && containsAny(lower,
		"max_completion_tokens",
		"not supported",
		"unsupported",
	)
}

func isThinkingBudgetDeprecatedMessage(lower string) bool {
	return containsAny(lower, "thinkingbudget", "thinking_budget", "thinkingconfig") &&
		containsAny(lower, "thinkinglevel", "thinking_level", "deprecated")
}

func isThinkingUnsupportedMessage(lower string) bool {
	return containsAny(lower, "reasoning", "thinking") && containsAny(lower,
		"unsupported",
		"not supported",
		"unknown",
		"unrecognized",
		"invalid",
		"unexpected",
		"not allowed",
		"extra",
		"deprecated",
		"cannot be set",
		"adaptive",
	)
}

func isParamUnsupportedMessage(match string) bool {
	lower := strings.ToLower(match)
	return isTemperatureUnsupportedMessage(lower) ||
		isMaxTokensUnsupportedMessage(lower) ||
		isThinkingBudgetDeprecatedMessage(lower) ||
		isThinkingUnsupportedMessage(lower)
}

type llmCallOptions struct {
	temp                  float64
	sendTemp              bool
	maxTokens             int
	useMaxCompletionTok   bool
	disableThinking       bool
	useThinkingLevel      bool
	isLocal               bool
	isBatch               bool
	skipSegmentValidation bool
	targetLang            string
	protectedTerms        []string
	baseMatcher           *termMatcher
	extraKeep             []string
}

func buildLLMCallOptions(params ChannelParams, source string, adaptations []string) llmCallOptions {
	return buildLLMCallOptionsEx(params, source, adaptations, false, nil)
}

func buildLLMCallOptionsEx(params ChannelParams, source string, adaptations []string, isBatch bool, protectedTerms []string) llmCallOptions {
	maxTok := resolveMaxTokens(params.MaxTokens, source)
	if isBatch {
		maxTok = resolveBatchMaxTokens(params.MaxTokens, source)
	}
	opts := llmCallOptions{
		temp:            params.Temperature,
		sendTemp:        params.TemperatureSet,
		maxTokens:       maxTok,
		disableThinking: params.DisableThinking,
		isBatch:         isBatch,
		protectedTerms:  protectedTerms,
	}
	if opts.temp < 0 {
		opts.temp = 0
	}
	for _, a := range adaptations {
		switch a {
		case adaptationOmitTemperature:
			opts.sendTemp = false
		case adaptationMaxCompletionTokens:
			opts.useMaxCompletionTok = true
		case adaptationThinkingLevel:
			opts.useThinkingLevel = true
		case adaptationOmitThinking:
			opts.disableThinking = false
			opts.useThinkingLevel = false
		}
	}
	return opts
}

func detectParamAdaptation(proto string, status int, matchText string, opts llmCallOptions) (adaptation string, next llmCallOptions, ok bool) {
	if status != http.StatusBadRequest && status != http.StatusUnprocessableEntity {
		return "", opts, false
	}
	lower := strings.ToLower(matchText)
	next = opts

	if opts.sendTemp && isTemperatureUnsupportedMessage(lower) {
		next.sendTemp = false
		return adaptationOmitTemperature, next, true
	}
	if proto == "openai_chat" && opts.maxTokens > 0 && !opts.useMaxCompletionTok && isMaxTokensUnsupportedMessage(lower) {
		next.useMaxCompletionTok = true
		return adaptationMaxCompletionTokens, next, true
	}
	if proto == "gemini" && opts.disableThinking && !opts.useThinkingLevel && isThinkingBudgetDeprecatedMessage(lower) {
		next.useThinkingLevel = true
		return adaptationThinkingLevel, next, true
	}
	if opts.disableThinking && isThinkingUnsupportedMessage(lower) {
		next.disableThinking = false
		next.useThinkingLevel = false
		return adaptationOmitThinking, next, true
	}
	return "", opts, false
}

func probeErrorPriority(err error) int {
	var pe *protocolHTTPError
	if errors.As(err, &pe) {
		switch {
		case pe.StatusCode == http.StatusUnauthorized ||
			pe.StatusCode == http.StatusPaymentRequired ||
			pe.StatusCode == http.StatusForbidden ||
			pe.StatusCode == http.StatusBadRequest ||
			pe.StatusCode == http.StatusUnprocessableEntity ||
			pe.StatusCode == 456:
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
		case pe.StatusCode == http.StatusUnauthorized ||
			pe.StatusCode == http.StatusPaymentRequired ||
			pe.StatusCode == http.StatusForbidden ||
			pe.StatusCode == http.StatusBadRequest ||
			pe.StatusCode == http.StatusUnprocessableEntity ||
			pe.StatusCode == http.StatusTooManyRequests ||
			pe.StatusCode == 456 ||
			pe.StatusCode >= http.StatusInternalServerError:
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
	case "cloud_auth_rejected", "deepl_auth_rejected", "cloud_key_required", "deepl_key_required",
		"deepl_unsupported_lang", "deepl_quota_exceeded",
		"cloud_rate_limited", "cloud_quota_exhausted", "cloud_upstream_forbidden",
		"cloud_param_unsupported", "cloud_bad_request",
		"invalid_endpoint", "model_required", "unsupported_protocol":
		return 50
	case "cloud_connection_failed", "cloud_timeout", "cloud_response_truncated", "cloud_non_translation", "engine_connection_failed", "engine_inference_failed", "engine_exited", "runtime_cooldown":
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
	MatchText   string
	Permanent   bool
	Transient   bool
}

func (e *protocolHTTPError) matchLower() string {
	if e.MatchText != "" {
		return strings.ToLower(e.MatchText + " " + e.BodySnippet)
	}
	return strings.ToLower(e.BodySnippet)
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
	match := e.matchLower()
	if isModelNotFoundError(match) {
		return false
	}
	switch e.Code {
	case "cloud_param_unsupported", "cloud_quota_exhausted", "cloud_upstream_forbidden":
		return false
	}
	if e.StatusCode == http.StatusUnauthorized || e.StatusCode == http.StatusForbidden {
		return true
	}
	if e.StatusCode == http.StatusNotFound || e.StatusCode == http.StatusMethodNotAllowed {
		return true
	}
	if e.StatusCode == http.StatusBadRequest || e.StatusCode == http.StatusUnprocessableEntity {
		if isParamUnsupportedMessage(match) {
			return false
		}
		for _, kw := range []string{
			"unsupported",
			"not found",
			"unrecognized",
			"invalid endpoint",
			"no route",
			"does not exist",
			"not supported",
		} {
			if strings.Contains(match, kw) {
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
	match := extractErrorMatchText(body)
	err := &protocolHTTPError{
		StatusCode:  status,
		RetryAfter:  parseRetryAfter(retryAfterHeader, time.Now().UTC()),
		BodySnippet: formatErrorDetail(string(body), apiKey),
		MatchText:   match,
	}
	switch {
	case isLocal && status >= http.StatusInternalServerError:
		err.Code = "engine_inference_failed"
		err.Transient = true
	case !isLocal && status == http.StatusPaymentRequired:
		err.Code = "cloud_quota_exhausted"
		err.Permanent = true
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		if !isLocal && isQuotaExhaustedError(status, match) {
			err.Code = "cloud_quota_exhausted"
		} else if !isLocal && status == http.StatusForbidden && isUpstreamForbidden403(match) {
			err.Code = "cloud_upstream_forbidden"
		} else if !isLocal && strings.TrimSpace(apiKey) != "" {
			err.Code = "cloud_auth_rejected"
		} else {
			err.Code = "cloud_key_required"
		}
		err.Permanent = true
	case status == http.StatusTooManyRequests:
		if !isLocal && isQuotaExhaustedError(status, match) {
			err.Code = "cloud_quota_exhausted"
			err.Permanent = true
		} else {
			err.Code = "cloud_rate_limited"
			err.Transient = true
		}
	case status >= http.StatusInternalServerError:
		if !isLocal && isUpstreamForbidden5xx(match) {
			err.Code = "cloud_upstream_forbidden"
			err.Permanent = true
		} else {
			err.Code = fmt.Sprintf("http_%d", status)
			err.Transient = true
		}
	case !isLocal && (status == http.StatusBadRequest || status == http.StatusUnprocessableEntity):
		if isQuotaExhaustedError(status, match) {
			err.Code = "cloud_quota_exhausted"
			err.Permanent = true
		} else {
			err.Code = "cloud_bad_request"
		}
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

func resolveBatchMaxTokens(param int, source string) int {
	est := estimateSourceTokens(source)*3 + 512
	if est < 1024 {
		est = 1024
	}
	if est > 8192 {
		est = 8192
	}
	if param > est {
		return param
	}
	return est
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
	client := newUpstreamHTTPClient(timeout)
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, "", classifyUpstreamTransportError(ctx, err)
	}
	defer resp.Body.Close()
	respBytes, err := readUpstreamBody(resp.Body)
	if err != nil {
		return nil, resp.StatusCode, resp.Header.Get("Retry-After"), err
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
	res, _, err := callLLMProtocolWithAdaptations(ctx, proto, baseURL, apiKey, modelID, source, targetLang, trace, params, nil)
	return res, err
}

func invokeLLMProtocol(ctx context.Context, proto, baseURL, apiKey, modelID string, prompt TranslationPrompt, source, trace string, opts llmCallOptions) (chatUsageResult, error) {
	switch proto {
	case "openai_chat":
		return callOpenAIChat(ctx, buildLLMEndpoint(baseURL, proto, modelID), apiKey, modelID, prompt, source, trace, opts)
	case "openai_responses":
		return callOpenAIResponses(ctx, buildLLMEndpoint(baseURL, proto, modelID), apiKey, modelID, prompt, source, trace, opts)
	case "anthropic":
		return callAnthropicMessages(ctx, buildLLMEndpoint(baseURL, proto, modelID), apiKey, modelID, prompt, source, trace, opts)
	case "gemini":
		return callGeminiGenerate(ctx, buildLLMEndpoint(baseURL, proto, modelID), apiKey, prompt, source, trace, opts)
	default:
		return chatUsageResult{}, &protocolHTTPError{Code: "unsupported_protocol", Permanent: true}
	}
}

func callLLMProtocolWithAdaptations(ctx context.Context, proto, baseURL, apiKey, modelID, source, targetLang, trace string, params ChannelParams, existingAdaptations []string) (chatUsageResult, []string, error) {
	prompt, err := BuildTranslationPrompt(modelID, []string{source}, targetLang)
	if err != nil {
		return chatUsageResult{}, nil, err
	}
	return callLLMProtocolWithPromptAndAdaptations(ctx, proto, baseURL, apiKey, modelID, prompt, source, targetLang, trace, params, existingAdaptations, false)
}

func callLLMProtocolWithPromptAndAdaptations(ctx context.Context, proto, baseURL, apiKey, modelID string, prompt TranslationPrompt, source, targetLang, trace string, params ChannelParams, existingAdaptations []string, skipValidation bool) (chatUsageResult, []string, error) {
	return callLLMProtocolWithPromptAndAdaptationsEx(ctx, proto, baseURL, apiKey, modelID, prompt, source, targetLang, trace, params, existingAdaptations, skipValidation, false, nil)
}

func callLLMProtocolWithPromptAndAdaptationsEx(ctx context.Context, proto, baseURL, apiKey, modelID string, prompt TranslationPrompt, source, targetLang, trace string, params ChannelParams, existingAdaptations []string, skipValidation, isBatch bool, protectedTerms []string) (chatUsageResult, []string, error) {
	return callLLMProtocolWithPromptAndAdaptationsTerms(ctx, proto, baseURL, apiKey, modelID, prompt, source, targetLang, trace, params, existingAdaptations, skipValidation, isBatch, protectedTerms, nil, nil)
}

func callLLMProtocolWithPromptAndAdaptationsTerms(ctx context.Context, proto, baseURL, apiKey, modelID string, prompt TranslationPrompt, source, targetLang, trace string, params ChannelParams, existingAdaptations []string, skipValidation, isBatch bool, protectedTerms []string, baseMatcher *termMatcher, extraKeep []string) (chatUsageResult, []string, error) {
	opts := buildLLMCallOptionsEx(params, source, existingAdaptations, isBatch, protectedTerms)
	opts.skipSegmentValidation = skipValidation
	opts.targetLang = targetLang
	opts.baseMatcher = baseMatcher
	opts.extraKeep = extraKeep
	var learned []string
	attemptedAdaptation := false

	for round := 0; round <= maxParamAdaptationRounds; round++ {
		res, callErr := invokeLLMProtocol(ctx, proto, baseURL, apiKey, modelID, prompt, source, trace, opts)
		if callErr == nil {
			if len(learned) > 0 {
				learned, _ = normalizeAdaptations(learned)
			}
			return res, learned, nil
		}
		if ctx.Err() != nil {
			return chatUsageResult{}, nil, errors.New("cancelled")
		}
		var pe *protocolHTTPError
		if !errors.As(callErr, &pe) {
			return chatUsageResult{}, nil, callErr
		}
		if pe.StatusCode != http.StatusBadRequest && pe.StatusCode != http.StatusUnprocessableEntity {
			return chatUsageResult{}, nil, callErr
		}
		if round < maxParamAdaptationRounds {
			if ad, nextOpts, ok := detectParamAdaptation(proto, pe.StatusCode, pe.matchLower(), opts); ok {
				attemptedAdaptation = true
				opts = nextOpts
				if ad == adaptationOmitThinking {
					filtered := learned[:0]
					for _, prev := range learned {
						if prev != adaptationThinkingLevel {
							filtered = append(filtered, prev)
						}
					}
					learned = filtered
				}
				learned = append(learned, ad)
				continue
			}
		}
		if attemptedAdaptation {
			return chatUsageResult{}, nil, &protocolHTTPError{
				Code:        "cloud_param_unsupported",
				StatusCode:  pe.StatusCode,
				RetryAfter:  pe.RetryAfter,
				BodySnippet: pe.BodySnippet,
				MatchText:   pe.MatchText,
				Permanent:   true,
			}
		}
		return chatUsageResult{}, nil, callErr
	}
	return chatUsageResult{}, nil, errors.New("operation_failed")
}

func (a *App) callLLMChannelWithProbe(ctx context.Context, ch Channel, modelID, source, targetLang, trace string) (chatUsageResult, string, error) {
	res, proto, _, err := a.callLLMChannelWithProbeOpts(ctx, ch, modelID, source, targetLang, trace, true)
	return res, proto, err
}

func (a *App) callLLMChannelWithProbeOpts(ctx context.Context, ch Channel, modelID, source, targetLang, trace string, persist bool) (chatUsageResult, string, []string, error) {
	prompt, err := BuildCloudTranslationPrompt(modelID, []string{source}, targetLang, nil, nil, false)
	if err != nil {
		return chatUsageResult{}, "", nil, err
	}
	return a.callLLMChannelWithPromptOpts(ctx, ch, modelID, prompt, source, targetLang, trace, persist, false)
}

func (a *App) callLLMChannelWithPromptOpts(ctx context.Context, ch Channel, modelID string, prompt TranslationPrompt, source, targetLang, trace string, persist, skipValidation bool) (chatUsageResult, string, []string, error) {
	return a.callLLMChannelWithPromptOptsEx(ctx, ch, modelID, prompt, source, targetLang, trace, persist, skipValidation, false, nil)
}

func (a *App) callLLMChannelWithPromptOptsEx(ctx context.Context, ch Channel, modelID string, prompt TranslationPrompt, source, targetLang, trace string, persist, skipValidation, isBatch bool, protectedTerms []string) (chatUsageResult, string, []string, error) {
	return a.callLLMChannelWithPromptOptsTerms(ctx, ch, modelID, prompt, source, targetLang, trace, persist, skipValidation, isBatch, protectedTerms, nil, nil)
}

func (a *App) callLLMChannelWithPromptOptsTerms(ctx context.Context, ch Channel, modelID string, prompt TranslationPrompt, source, targetLang, trace string, persist, skipValidation, isBatch bool, protectedTerms []string, baseMatcher *termMatcher, extraKeep []string) (chatUsageResult, string, []string, error) {
	baseURL, _, err := NormalizeLLMBaseURL(ch.BaseURL)
	if err != nil {
		return chatUsageResult{}, "", nil, &protocolHTTPError{Code: "invalid_endpoint", Permanent: true}
	}
	modelID = strings.TrimSpace(modelID)
	if modelID == "" {
		return chatUsageResult{}, "", nil, &protocolHTTPError{Code: "model_required", Permanent: true}
	}
	apiKey := strings.TrimSpace(ch.APIKey)
	if apiKey == "" {
		return chatUsageResult{}, "", nil, &protocolHTTPError{Code: "cloud_key_required", Permanent: true}
	}

	protoCfg := normalizedProtocolOrAuto(ch.Protocol)
	isAuto := protoCfg == "auto"
	candidates := protocolProbeOrder(ch, modelID)
	existingAdaptations := channelModelAdaptations(ch, modelID)
	var errs []error
	var attempts []protocolAttempt
	for idx, proto := range candidates {
		res, learned, callErr := callLLMProtocolWithPromptAndAdaptationsTerms(ctx, proto, baseURL, apiKey, modelID, prompt, source, targetLang, trace, ch.Params, existingAdaptations, skipValidation, isBatch, protectedTerms, baseMatcher, extraKeep)
		if callErr == nil {
			if persist {
				detProto := ""
				if isAuto {
					detProto = proto
				}
				if detProto != "" || len(learned) > 0 {
					a.recordDetectedAndAdaptationsFor(ch, modelID, detProto, learned)
				}
			}
			return res, proto, learned, nil
		}
		if ctx.Err() != nil {
			return chatUsageResult{}, "", nil, errors.New("cancelled")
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
		return chatUsageResult{}, "", nil, errors.New("operation_failed")
	}
	if !isAuto {
		return chatUsageResult{}, "", nil, errs[0]
	}
	primary := selectPrimaryProbeError(errs)
	if primary == nil {
		primary = errors.New("operation_failed")
	}
	return chatUsageResult{}, "", nil, &probeAggregateError{err: primary, attempts: attempts}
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
	case "cloud_key_required", "cloud_auth_rejected", "cloud_upstream_forbidden", "cloud_quota_exhausted", "cloud_param_unsupported",
		"deepl_key_required", "deepl_auth_rejected", "deepl_unsupported_lang", "deepl_quota_exceeded",
		"cloud_not_configured", "invalid_endpoint", "model_required", "unsupported_protocol":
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
	if err == nil || err.Error() == "cancelled" || err.Error() == "invalid_response" || err.Error() == "empty_response" || err.Error() == errCodeCloudNonTranslation {
		return false
	}
	var pe *protocolHTTPError
	if errors.As(err, &pe) {
		return pe.Transient
	}
	switch err.Error() {
	case "cloud_rate_limited", "cloud_connection_failed", "cloud_timeout", "cloud_response_truncated", "engine_connection_failed", "engine_inference_failed":
		return true
	}
	return false
}
