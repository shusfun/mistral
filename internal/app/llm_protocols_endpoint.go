package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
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
