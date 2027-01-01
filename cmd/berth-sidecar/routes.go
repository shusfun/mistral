package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	defaultRouteTimeout = 25 * time.Second
	longRouteTimeout    = 180 * time.Second
	probeRouteTimeout   = 60 * time.Second
	runtimeRouteTimeout = 120 * time.Second
)

type routeSpec struct {
	httpMethod   string
	path         string
	queryKeys    []string
	pathIDKey    string
	runtimeRoute bool
	sendBody     bool
	stream       bool
	timeout      time.Duration
}

type resolvedRequest struct {
	httpMethod string
	relURL     string
	body       []byte
	stream     bool
	timeout    time.Duration
}

func decodeParamsMap(raw json.RawMessage) (map[string]any, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return map[string]any{}, nil
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("params must be a JSON object")
	}
	if m == nil {
		return map[string]any{}, nil
	}
	return m, nil
}

func stringifyQueryVal(v any) (string, bool) {
	switch tv := v.(type) {
	case nil:
		return "", false
	case string:
		if strings.TrimSpace(tv) == "" {
			return "", false
		}
		return tv, true
	case bool:
		if tv {
			return "1", true
		}
		return "0", true
	case float64:
		if tv == float64(int64(tv)) {
			return fmt.Sprintf("%d", int64(tv)), true
		}
		return fmt.Sprintf("%g", tv), true
	default:
		return "", false
	}
}

func resolveRoute(method string, rawParams json.RawMessage) (resolvedRequest, bool, error) {
	spec, ok := rpcRoutes[method]
	if !ok {
		return resolvedRequest{}, false, nil
	}
	params, err := decodeParamsMap(rawParams)
	if err != nil {
		return resolvedRequest{}, true, err
	}

	relPath := spec.path
	if spec.runtimeRoute {
		action, _ := params["action"].(string)
		action = strings.TrimSpace(action)
		if !allowedRuntimeActions[action] {
			return resolvedRequest{}, true, fmt.Errorf("invalid runtime action: %q", action)
		}
		relPath = fmt.Sprintf(spec.path, url.PathEscape(action))
		delete(params, "action")
		if action == "rollback" {
			params = map[string]any{}
		}
	} else if spec.pathIDKey != "" {
		rawID, _ := params[spec.pathIDKey].(string)
		rawID = strings.TrimSpace(rawID)
		if rawID == "" || strings.ContainsAny(rawID, "/\\?#") {
			return resolvedRequest{}, true, fmt.Errorf("missing or invalid %s", spec.pathIDKey)
		}
		relPath = fmt.Sprintf(spec.path, url.PathEscape(rawID))
		delete(params, spec.pathIDKey)
	}

	if len(spec.queryKeys) > 0 {
		q := url.Values{}
		for _, k := range spec.queryKeys {
			if val, ok := stringifyQueryVal(params[k]); ok {
				q.Set(k, val)
			}
			delete(params, k)
		}
		if encoded := q.Encode(); encoded != "" {
			relPath += "?" + encoded
		}
	}

	var bodyBytes []byte
	if spec.sendBody && len(params) > 0 {
		bodyBytes, err = json.Marshal(params)
		if err != nil {
			return resolvedRequest{}, true, fmt.Errorf("marshal request body: %w", err)
		}
	}

	timeout := spec.timeout
	if timeout <= 0 {
		timeout = defaultRouteTimeout
	}
	return resolvedRequest{
		httpMethod: spec.httpMethod,
		relURL:     relPath,
		body:       bodyBytes,
		stream:     spec.stream,
		timeout:    timeout,
	}, true, nil
}

func readBoundedBody(r io.Reader, limit int64) ([]byte, error) {
	limited := io.LimitReader(r, limit+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		return nil, errors.New("response_too_large")
	}
	return raw, nil
}

func mapUpstreamHTTPError(status int, parsed any) *rpcErrorBody {
	data := map[string]any{"status": status}
	reason := "upstream_error"
	if m, ok := parsed.(map[string]any); ok {
		if e, ok := m["error"].(string); ok && strings.TrimSpace(e) != "" {
			reason = strings.TrimSpace(e)
			data["error"] = reason
		}
		if d, ok := m["detail"].(string); ok && strings.TrimSpace(d) != "" {
			data["detail"] = strings.TrimSpace(d)
		}
		if r, ok := m["reason"].(string); ok && strings.TrimSpace(r) != "" {
			data["reason"] = strings.TrimSpace(r)
		}
	}
	if _, ok := data["reason"]; !ok {
		data["reason"] = reason
	}
	code := codeUpstreamError
	switch {
	case status == http.StatusBadRequest || status == http.StatusUnprocessableEntity:
		code = codeInvalidParams
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		code = codeAuthForbidden
	case status == http.StatusServiceUnavailable || status == http.StatusBadGateway:
		code = codeServiceUnavailable
	case status == http.StatusGatewayTimeout || status == http.StatusRequestTimeout:
		code = codeTimeoutOrCancelled
	}
	return &rpcErrorBody{Code: code, Message: reason, Data: data}
}
