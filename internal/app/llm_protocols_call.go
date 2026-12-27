package app

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
)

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
