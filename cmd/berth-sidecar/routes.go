package main

import (
	"encoding/json"
	"fmt"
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
	timeout      time.Duration
}

type resolvedRequest struct {
	httpMethod string
	relURL     string
	body       []byte
	timeout    time.Duration
}

var allowedRuntimeActions = map[string]bool{
	"start":        true,
	"stop":         true,
	"restart":      true,
	"fallback-cpu": true,
	"rollback":     true,
}

var rpcRoutes = map[string]routeSpec{
	// Read methods
	"mistral.live":               {httpMethod: http.MethodGet, path: "/api/v1/overview/live"},
	"mistral.stats":              {httpMethod: http.MethodGet, path: "/api/v1/stats", queryKeys: []string{"window"}},
	"mistral.capabilities":       {httpMethod: http.MethodGet, path: "/api/v1/capabilities", queryKeys: []string{"backend"}},
	"mistral.devices":            {httpMethod: http.MethodGet, path: "/api/v1/devices"},
	"mistral.channels.list":      {httpMethod: http.MethodGet, path: "/api/v1/channels"},
	"mistral.models.list":        {httpMethod: http.MethodGet, path: "/api/v1/models"},
	"mistral.assets.list":        {httpMethod: http.MethodGet, path: "/api/v1/assets", queryKeys: []string{"backend", "repository", "refresh"}, timeout: probeRouteTimeout},
	"mistral.catalog.get":        {httpMethod: http.MethodGet, path: "/api/v1/catalog"},
	"mistral.recommend.get":      {httpMethod: http.MethodGet, path: "/api/v1/recommend", queryKeys: []string{"model", "version"}},
	"mistral.deployments.logs":   {httpMethod: http.MethodGet, path: "/api/v1/deployments/logs", queryKeys: []string{"id"}},
	"mistral.glossary.list":      {httpMethod: http.MethodGet, path: "/api/v1/glossary", queryKeys: []string{"target_lang"}},
	"mistral.packs.list":         {httpMethod: http.MethodGet, path: "/api/v1/packs"},
	"mistral.revisions.list":     {httpMethod: http.MethodGet, path: "/api/v1/revisions", queryKeys: []string{"limit"}},
	"mistral.clients.list":       {httpMethod: http.MethodGet, path: "/api/v1/clients", queryKeys: []string{"status"}},
	"mistral.clients.get":        {httpMethod: http.MethodGet, path: "/api/v1/clients/%s", pathIDKey: "id"},
	"mistral.clients.events":     {httpMethod: http.MethodGet, path: "/api/v1/clients/events", queryKeys: []string{"limit"}},
	"mistral.clients.policy.get": {httpMethod: http.MethodGet, path: "/api/v1/clients/policy"},
	"mistral.token.get":          {httpMethod: http.MethodGet, path: "/api/v1/token"},
	"mistral.cache.stats":        {httpMethod: http.MethodGet, path: "/api/v1/cache/stats"},
	"mistral.logs.get":           {httpMethod: http.MethodGet, path: "/api/v1/logs"},
	"mistral.diagnostics.get":    {httpMethod: http.MethodGet, path: "/api/v1/diagnostics", timeout: probeRouteTimeout},
	"mistral.storage.temp":       {httpMethod: http.MethodGet, path: "/api/v1/storage/temp"},

	// Action & egress methods
	"mistral.translate":           {httpMethod: http.MethodPost, path: "/api/v1/translate", sendBody: true, timeout: longRouteTimeout},
	"mistral.channels.models":     {httpMethod: http.MethodPost, path: "/api/v1/channels/models", sendBody: true, timeout: probeRouteTimeout},
	"mistral.channels.test":       {httpMethod: http.MethodPost, path: "/api/v1/channels/test", sendBody: true, timeout: probeRouteTimeout},
	"mistral.runtime.control":     {httpMethod: http.MethodPost, path: "/api/v1/runtime/%s", runtimeRoute: true, sendBody: true, timeout: runtimeRouteTimeout},
	"mistral.tasks.cancel":        {httpMethod: http.MethodPost, path: "/api/v1/tasks/cancel", sendBody: true},
	"mistral.glossary.curate.run": {httpMethod: http.MethodPost, path: "/api/v1/glossary/curate/run", sendBody: true, timeout: longRouteTimeout},
	"mistral.deployments.prepare": {httpMethod: http.MethodPost, path: "/api/v1/deployments/prepare", sendBody: true, timeout: probeRouteTimeout},
	"mistral.assets.install":      {httpMethod: http.MethodPost, path: "/api/v1/assets/install", sendBody: true, timeout: probeRouteTimeout},
	"mistral.ocr.install":         {httpMethod: http.MethodPost, path: "/api/v1/ocr/install", sendBody: true, timeout: probeRouteTimeout},

	// Mutation methods
	"mistral.channels.save":          {httpMethod: http.MethodPost, path: "/api/v1/channels/save", sendBody: true},
	"mistral.channels.delete":        {httpMethod: http.MethodPost, path: "/api/v1/channels/delete", sendBody: true},
	"mistral.channels.order":         {httpMethod: http.MethodPost, path: "/api/v1/channels/order", sendBody: true},
	"mistral.deployments.save":       {httpMethod: http.MethodPost, path: "/api/v1/deployments", sendBody: true},
	"mistral.deployments.delete":     {httpMethod: http.MethodPost, path: "/api/v1/deployments/delete", sendBody: true},
	"mistral.deployments.rollback":   {httpMethod: http.MethodPost, path: "/api/v1/deployments/rollback", sendBody: true},
	"mistral.models.delete":          {httpMethod: http.MethodPost, path: "/api/v1/models/delete", sendBody: true},
	"mistral.models.rollback":        {httpMethod: http.MethodPost, path: "/api/v1/models/rollback", sendBody: true},
	"mistral.glossary.save":          {httpMethod: http.MethodPost, path: "/api/v1/glossary/save", sendBody: true},
	"mistral.glossary.delete":        {httpMethod: http.MethodPost, path: "/api/v1/glossary/delete", sendBody: true},
	"mistral.glossary.adopt":         {httpMethod: http.MethodPost, path: "/api/v1/glossary/adopt", sendBody: true},
	"mistral.glossary.reject":        {httpMethod: http.MethodPost, path: "/api/v1/glossary/reject", sendBody: true},
	"mistral.glossary.batch":         {httpMethod: http.MethodPost, path: "/api/v1/glossary/batch", sendBody: true},
	"mistral.glossary.import":        {httpMethod: http.MethodPost, path: "/api/v1/glossary/import", sendBody: true},
	"mistral.glossary.batches.undo":  {httpMethod: http.MethodPost, path: "/api/v1/glossary/batches/undo", sendBody: true},
	"mistral.glossary.curate.config": {httpMethod: http.MethodPost, path: "/api/v1/glossary/curate/config", sendBody: true},
	"mistral.packs.configure":        {httpMethod: http.MethodPost, path: "/api/v1/packs/configure", sendBody: true},
	"mistral.packs.rollback":         {httpMethod: http.MethodPost, path: "/api/v1/packs/rollback", sendBody: true},
	"mistral.packs.abort":            {httpMethod: http.MethodPost, path: "/api/v1/packs/abort", sendBody: true},
	"mistral.packs.delete":           {httpMethod: http.MethodPost, path: "/api/v1/packs/delete", sendBody: true},
	"mistral.revisions.save":         {httpMethod: http.MethodPost, path: "/api/v1/revisions", sendBody: true},
	"mistral.revisions.delete":       {httpMethod: http.MethodPost, path: "/api/v1/revisions/delete", sendBody: true},
	"mistral.clients.pair.approve":   {httpMethod: http.MethodPost, path: "/api/v1/extension/pair/approve", sendBody: true},
	"mistral.clients.pair.reject":    {httpMethod: http.MethodPost, path: "/api/v1/extension/pair/reject", sendBody: true},
	"mistral.clients.update":         {httpMethod: http.MethodPatch, path: "/api/v1/clients/%s", pathIDKey: "id", sendBody: true},
	"mistral.clients.delete":         {httpMethod: http.MethodDelete, path: "/api/v1/clients/%s", pathIDKey: "id"},
	"mistral.clients.revoke":         {httpMethod: http.MethodPost, path: "/api/v1/clients/revoke", sendBody: true},
	"mistral.clients.prune":          {httpMethod: http.MethodPost, path: "/api/v1/clients/prune", sendBody: true},
	"mistral.clients.policy.set":     {httpMethod: http.MethodPut, path: "/api/v1/clients/policy", sendBody: true},
	"mistral.token.rotate":           {httpMethod: http.MethodPost, path: "/api/v1/token/rotate", sendBody: true},
	"mistral.cache.clear":            {httpMethod: http.MethodPost, path: "/api/v1/cache/clear", sendBody: true},
	"mistral.settings.save":          {httpMethod: http.MethodPost, path: "/api/v1/settings", sendBody: true},
	"mistral.settings.reset":         {httpMethod: http.MethodPost, path: "/api/v1/settings/reset", sendBody: true},
	"mistral.storage.cleanup":        {httpMethod: http.MethodPost, path: "/api/v1/storage/cleanup", sendBody: true},
	"mistral.usage.clear":            {httpMethod: http.MethodPost, path: "/api/v1/usage/clear", sendBody: true},
	"mistral.ocr.delete":             {httpMethod: http.MethodPost, path: "/api/v1/ocr/delete", sendBody: true},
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
		timeout:    timeout,
	}, true, nil
}
