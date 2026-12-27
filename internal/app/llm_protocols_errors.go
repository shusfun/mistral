package app

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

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
