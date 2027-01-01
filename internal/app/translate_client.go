package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"
	"time"
)

func isLocalRouteEnabled(cfg Config) bool {
	for _, id := range cfg.RouteOrder {
		if strings.TrimSpace(id) == "local" {
			return true
		}
	}
	return false
}

func routeRetryAfterSeconds(root *App, routeID string, err error) int {
	if d := routeErrorRetryAfter(err); d > 0 {
		return int(math.Ceil(d.Seconds()))
	}
	if routeID != "" {
		br := root.ensureBreakers()
		h := br.snapshot(routeID, true)
		if h.State == "cooldown" && h.Until != nil {
			if rem := h.Until.Sub(br.nowTime()); rem > 0 {
				return int(math.Ceil(rem.Seconds()))
			}
		}
	}
	return 0
}

type TranslateSegmentResult struct {
	Source      string        `json:"source"`
	RawSource   string        `json:"raw_source,omitempty"`
	Box         *[4]float64   `json:"box,omitempty"`
	Lines       []OCRLineGeom `json:"lines,omitempty"`
	Translation string        `json:"translation,omitempty"`
	Channel     string        `json:"channel,omitempty"`
	SourceKind  string        `json:"source_kind,omitempty"`
	Error       string        `json:"error,omitempty"`
}

type TranslateRequest struct {
	Text                string `json:"text"`
	ImageBase64         string `json:"image_base64"`
	ImagePath           string `json:"image_path,omitempty"`
	IncludeImagePreview bool   `json:"include_image_preview,omitempty"`
	SourceLang          string `json:"source_lang"`
	TargetLang          string `json:"target_lang"`
	Routing             string `json:"routing"`
	Model               string `json:"model"`
	PreserveLines       bool   `json:"preserve_lines"`
	ConfirmCloudImage   bool   `json:"confirm_cloud_image"`
	ReadyOnly           bool   `json:"ready_only"`
	OCRDerived          bool   `json:"ocr_derived"`
}

type TranslateResponse struct {
	Segments                  []TranslateSegmentResult `json:"segments"`
	OCRText                   string                   `json:"ocr_text,omitempty"`
	OCRRawText                string                   `json:"ocr_raw_text,omitempty"`
	OCRMs                     int64                    `json:"ocr_ms,omitempty"`
	ImageDataURL              string                   `json:"image_data_url,omitempty"`
	FallbackReason            string                   `json:"fallback_reason,omitempty"`
	ModelUsed                 string                   `json:"model_used,omitempty"`
	DetectedSourceLang        string                   `json:"detected_source_lang,omitempty"`
	CloudConfirmationRequired bool                     `json:"cloud_confirmation_required,omitempty"`
}

func extractChatCompletionText(body []byte) (string, error) {
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
			Text string `json:"text"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", errors.New("invalid_response")
	}
	if len(parsed.Choices) == 0 {
		return "", errors.New("empty_response")
	}
	txt := strings.TrimSpace(parsed.Choices[0].Message.Content)
	if txt == "" {
		txt = strings.TrimSpace(parsed.Choices[0].Text)
	}
	if txt == "" {
		return "", errors.New("empty_response")
	}
	// Strip optional markdown code fences if a general chat model wrapped single output
	if strings.HasPrefix(txt, "```") && strings.HasSuffix(txt, "```") {
		lines := strings.Split(txt, "\n")
		if len(lines) >= 3 {
			txt = strings.TrimSpace(strings.Join(lines[1:len(lines)-1], "\n"))
		}
	}
	return txt, nil
}

func (a *App) callChatModelSingle(ctx context.Context, endpoint, bearer, modelID, promptModel, source, targetLang, trace string) (string, error) {
	doAttempt := func(strict bool) (string, error) {
		prompt, err := BuildTranslationPromptWithOptions(promptModel, []string{source}, targetLang, PromptOptions{StrictRetry: strict})
		if err != nil {
			return "", err
		}
		messages := make([]map[string]string, 0, 2)
		if strings.TrimSpace(prompt.System) != "" {
			messages = append(messages, map[string]string{"role": "system", "content": prompt.System})
		}
		messages = append(messages, map[string]string{"role": "user", "content": prompt.User})
		reqPayload := map[string]any{
			"model":       modelID,
			"messages":    messages,
			"temperature": 0.1,
			"stream":      false,
		}
		encoded, err := json.Marshal(reqPayload)
		if err != nil {
			return "", err
		}
		req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(encoded))
		if err != nil {
			return "", err
		}
		req.Header.Set("Content-Type", "application/json")
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if trace != "" {
			req.Header.Set("traceparent", trace)
		}
		client := newUpstreamHTTPClient(90 * time.Second)
		resp, err := client.Do(req)
		if err != nil {
			if bearer == "" && !isTimeoutError(err) {
				return "", errors.New("engine_connection_failed")
			}
			return "", classifyUpstreamTransportError(ctx, err)
		}
		defer resp.Body.Close()
		respBytes, err := readUpstreamBody(resp.Body)
		if err != nil {
			return "", err
		}
		if resp.StatusCode != 200 {
			if bearer == "" && resp.StatusCode >= http.StatusInternalServerError {
				return "", errors.New("engine_inference_failed")
			}
			if resp.StatusCode == 401 || resp.StatusCode == 403 {
				return "", errors.New("cloud_key_required")
			}
			return "", errors.New("operation_failed")
		}
		translated, err := extractChatCompletionText(respBytes)
		if err != nil {
			return "", err
		}
		if looksLikeNonTranslationWithTerms(source, translated, targetLang, a.customProtectedTerms()) {
			if bearer == "" {
				return "", errLocalNonTranslation
			}
			return "", errors.New(errCodeCloudNonTranslation)
		}
		if !validTranslatedSegmentPlaceholders(source, translated) {
			return "", errors.New("invalid_response")
		}
		return translated, nil
	}
	translated, err := doAttempt(false)
	if err != nil && !SingleTextModel(promptModel) && ctx.Err() == nil && (err.Error() == errCodeCloudNonTranslation || errors.Is(err, errLocalNonTranslation)) {
		translated, err = doAttempt(true)
	}
	return translated, err
}

func (a *App) reserveTranslationEngine(readyOnly bool) (*engineProcess, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if isProcessReady(a.engine) && a.state.State == "running" {
		a.state.Active++
		a.lastUse = time.Now()
		return a.engine, nil
	}
	if readyOnly {
		return nil, errors.New("translation_model_not_ready")
	}
	if a.engine == nil && !a.config.AutoStart {
		return nil, errors.New("runtime_stopped")
	}
	a.state.Active++
	a.lastUse = time.Now()
	return nil, nil
}

func (a *App) releaseTranslationEngine() {
	a.mu.Lock()
	a.state.Active--
	a.lastUse = time.Now()
	a.mu.Unlock()
}

func (a *App) translateLocalSegment(ctx context.Context, process *engineProcess, source, targetLang, trace string) (string, string, error) {
	a.mu.Lock()
	if a.engine != process || a.state.State != "running" {
		a.mu.Unlock()
		return "", "", errors.New("engine_exited")
	}
	modelName := a.config.Model
	a.state.Requests++
	a.mu.Unlock()
	translation, err := a.root().translateChatWithSplit(ctx, "local", process.target+"/v1/chat/completions", "", process.modelID, modelName, source, targetLang, trace)
	return translation, modelName, err
}

func (a *App) translateCloudSegment(ctx context.Context, cloudURL, cloudKey, cloudModel, source, targetLang, trace string) (string, error) {
	if strings.TrimSpace(cloudURL) == "" || strings.TrimSpace(cloudModel) == "" {
		return "", errors.New("cloud_not_configured")
	}
	if strings.TrimSpace(cloudKey) == "" {
		return "", errors.New("cloud_key_required")
	}
	modelID := strings.TrimSpace(cloudModel)
	return a.callChatModelSingle(ctx, strings.TrimSpace(cloudURL), strings.TrimSpace(cloudKey), modelID, modelID, source, targetLang, trace)
}
