package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var deeplLangMap = map[string]string{
	"zh-CN": "ZH-HANS",
	"zh-TW": "ZH-HANT",
	"en":    "EN",
	"ja":    "JA",
	"ko":    "KO",
	"fr":    "FR",
	"de":    "DE",
	"es":    "ES",
	"ru":    "RU",
}

var deeplTagRestoreRe = regexp.MustCompile(`(?i)<x\s+id="(\d+)"\s*(?:/>|></x>)`)

func escapeDeepLXML(s string) string {
	s = strings.ReplaceAll(s, "&", "&amp;")
	s = strings.ReplaceAll(s, "<", "&lt;")
	s = strings.ReplaceAll(s, ">", "&gt;")
	return s
}

func unescapeDeepLXML(s string) string {
	s = strings.ReplaceAll(s, "&gt;", ">")
	s = strings.ReplaceAll(s, "&lt;", "<")
	s = strings.ReplaceAll(s, "&amp;", "&")
	return s
}

func EncodeDeepLXML(source string) (string, []string) {
	if _, err := LoadTranslationRules(); err != nil || placeholderRe == nil {
		return escapeDeepLXML(source), nil
	}
	locs := placeholderRe.FindAllStringIndex(source, -1)
	if len(locs) == 0 {
		return escapeDeepLXML(source), nil
	}
	tokens := make([]string, 0, len(locs))
	var b strings.Builder
	cursor := 0
	for _, loc := range locs {
		b.WriteString(escapeDeepLXML(source[cursor:loc[0]]))
		idx := len(tokens)
		tokens = append(tokens, source[loc[0]:loc[1]])
		fmt.Fprintf(&b, `<x id="%d"/>`, idx)
		cursor = loc[1]
	}
	b.WriteString(escapeDeepLXML(source[cursor:]))
	return b.String(), tokens
}

func DecodeDeepLXML(xmlResult string, tokens []string) string {
	restored := deeplTagRestoreRe.ReplaceAllStringFunc(xmlResult, func(match string) string {
		sub := deeplTagRestoreRe.FindStringSubmatch(match)
		if len(sub) != 2 {
			return ""
		}
		idx, err := strconv.Atoi(sub[1])
		if err != nil || idx < 0 || idx >= len(tokens) {
			return ""
		}
		return tokens[idx]
	})
	return unescapeDeepLXML(restored)
}

func ResolveDeepLEndpoint(customURL, key string) (string, error) {
	trimmed := strings.TrimSpace(customURL)
	if trimmed != "" {
		u, err := url.Parse(trimmed)
		if err != nil || u.Host == "" || u.User != nil {
			return "", errors.New("invalid_endpoint")
		}
		if u.Scheme != "https" && !(u.Scheme == "http" && isLoopbackHostname(u.Hostname())) {
			return "", errors.New("invalid_endpoint")
		}
		p := strings.TrimRight(u.Path, "/")
		if !strings.HasSuffix(p, "/translate") {
			if p == "" {
				p = "/v2"
			}
			p += "/translate"
		}
		u.Path = p
		u.RawQuery = ""
		u.Fragment = ""
		return u.String(), nil
	}
	if strings.HasSuffix(strings.TrimSpace(key), ":fx") {
		return "https://api-free.deepl.com/v2/translate", nil
	}
	return "https://api.deepl.com/v2/translate", nil
}

type deepLResult struct {
	text               string
	detectedSourceLang string
}

func callDeepLSingle(ctx context.Context, customURL, apiKey, source, targetLang, trace string) (string, error) {
	res, err := callDeepLSingleWithMeta(ctx, customURL, apiKey, source, targetLang, trace)
	return res.text, err
}

func callDeepLSingleWithMeta(ctx context.Context, customURL, apiKey, source, targetLang, trace string) (deepLResult, error) {
	return callDeepLSingleWithMetaTerms(ctx, customURL, apiKey, source, targetLang, trace, nil)
}

func callDeepLSingleWithMetaTerms(ctx context.Context, customURL, apiKey, source, targetLang, trace string, protectedTerms []string) (deepLResult, error) {
	key := strings.TrimSpace(apiKey)
	if key == "" {
		return deepLResult{}, errors.New("deepl_key_required")
	}
	endpoint, err := ResolveDeepLEndpoint(customURL, key)
	if err != nil {
		return deepLResult{}, err
	}
	xmlText, tokens := EncodeDeepLXML(source)
	dlLang := deeplLangMap[NormalizeRuleLang(targetLang)]
	if dlLang == "" {
		return deepLResult{}, &protocolHTTPError{Code: "deepl_unsupported_lang", Permanent: true}
	}
	body, err := json.Marshal(map[string]any{
		"text":         []string{xmlText},
		"target_lang":  dlLang,
		"tag_handling": "xml",
		"ignore_tags":  []string{"x"},
	})
	if err != nil {
		return deepLResult{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return deepLResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "DeepL-Auth-Key "+key)
	if trace != "" {
		req.Header.Set("traceparent", trace)
	}
	client := &http.Client{Timeout: 60 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return deepLResult{}, errors.New("cancelled")
		}
		return deepLResult{}, &protocolHTTPError{Code: "cloud_connection_failed", Transient: true}
	}
	defer resp.Body.Close()
	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return deepLResult{}, errors.New("invalid_response")
	}
	if resp.StatusCode == 401 || resp.StatusCode == 403 {
		return deepLResult{}, &protocolHTTPError{
			Code:        "deepl_auth_rejected",
			StatusCode:  resp.StatusCode,
			BodySnippet: formatErrorDetail(string(respBytes), key),
			Permanent:   true,
		}
	}
	if resp.StatusCode == 456 {
		return deepLResult{}, &protocolHTTPError{
			Code:        "deepl_quota_exceeded",
			StatusCode:  resp.StatusCode,
			BodySnippet: formatErrorDetail(string(respBytes), key),
			MatchText:   extractErrorMatchText(respBytes),
			Permanent:   true,
		}
	}
	if resp.StatusCode == 429 {
		return deepLResult{}, &protocolHTTPError{
			Code:        "cloud_rate_limited",
			StatusCode:  resp.StatusCode,
			RetryAfter:  parseRetryAfter(resp.Header.Get("Retry-After"), time.Now().UTC()),
			BodySnippet: formatErrorDetail(string(respBytes), key),
			MatchText:   extractErrorMatchText(respBytes),
			Transient:   true,
		}
	}
	if resp.StatusCode != 200 {
		return deepLResult{}, classifyHTTPFailureWithKey(resp.StatusCode, resp.Header.Get("Retry-After"), respBytes, false, key)
	}
	var parsed struct {
		Translations []struct {
			Text                   string `json:"text"`
			DetectedSourceLanguage string `json:"detected_source_language"`
		} `json:"translations"`
	}
	if err := json.Unmarshal(respBytes, &parsed); err != nil || len(parsed.Translations) != 1 {
		return deepLResult{}, errors.New("invalid_response")
	}
	decoded := DecodeDeepLXML(parsed.Translations[0].Text, tokens)
	if looksLikeNonTranslationWithTerms(source, decoded, targetLang, protectedTerms) {
		return deepLResult{}, newNonTranslationError(source, decoded, targetLang, protectedTerms, chatUsageResult{}, false)
	}
	if !ValidTranslatedSegment(source, decoded) {
		return deepLResult{}, errors.New("invalid_response")
	}
	return deepLResult{
		text:               decoded,
		detectedSourceLang: strings.ToLower(strings.TrimSpace(parsed.Translations[0].DetectedSourceLanguage)),
	}, nil
}
