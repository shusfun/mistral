package app

import (
	"context"
	"encoding/json"
	"errors"
	"html"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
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
