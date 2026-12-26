package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/app"
)

const (
	healthzTimeout = 2 * time.Second
	apiTimeout     = 10 * time.Second
	maxRespBytes   = 4 << 20
	clientTypeName = "mistralctl"
)

func normalizeVersionTag(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return ""
	}
	return "v" + strings.TrimPrefix(v, "v")
}

func setHandshakeHeaders(req *http.Request) {
	req.Header.Set(app.HeaderClientType, clientTypeName)
	req.Header.Set(app.HeaderClientVersion, normalizeVersionTag(app.Version))
	req.Header.Set(app.HeaderClientAPIVersion, strconv.Itoa(app.ClientAPIVersion))
}

var (
	reBearerToken = regexp.MustCompile(`(?i)Bearer\s+\S+`)
	reAuthHeader  = regexp.MustCompile(`(?i)Authorization:\s*[^\r\n"]+`)
)

// ClientView matches the API JSON contract for /api/v1/clients.
type ClientView struct {
	ID                  string     `json:"id"`
	ClientType          string     `json:"client_type"`
	ClientID            string     `json:"client_id"`
	DisplayName         string     `json:"display_name"`
	Label               string     `json:"label"`
	ClientVersion       string     `json:"client_version"`
	TokenHint           string     `json:"token_hint"`
	Scopes              []string   `json:"scopes"`
	ApprovedExe         string     `json:"approved_exe"`
	ApprovedSigner      string     `json:"approved_signer"`
	ApprovedSignerValid *bool      `json:"approved_signer_valid"`
	ApprovedParent      string     `json:"approved_parent"`
	FirstAuthorizedAt   time.Time  `json:"first_authorized_at"`
	LastReauthorizedAt  *time.Time `json:"last_reauthorized_at"`
	ReauthorizeCount    int        `json:"reauthorize_count"`
	LastUsedAt          *time.Time `json:"last_used_at"`
	LastUsedExe         string     `json:"last_used_exe"`
	ExpiresPolicy       string     `json:"expires_policy"`
	ExpiresAt           *time.Time `json:"expires_at"`
	Status              string     `json:"status"`
	EndedAt             *time.Time `json:"ended_at"`
	EndReason           string     `json:"end_reason"`
	Online              bool       `json:"online"`
	Migrated            bool       `json:"migrated"`
}

type batchRevokeRequest struct {
	ClientType   string `json:"client_type,omitempty"`
	All          bool   `json:"all,omitempty"`
	ExceptOnline bool   `json:"except_online,omitempty"`
}

type onlineClient struct {
	addr  string
	token string
	http  *http.Client
}

func validateLoopbackAddr(addr string) error {
	host, portRaw, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("实例地址不是有效的回环地址: %s", addr)
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("拒绝连接非回环地址: %s", addr)
	}
	port, err := strconv.Atoi(portRaw)
	if err != nil || port <= 0 || port > 65535 {
		return fmt.Errorf("实例端口无效: %s", addr)
	}
	return nil
}

func newNoRedirectClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func redactToken(s, token string) string {
	if s == "" {
		return ""
	}
	out := s
	if token != "" {
		out = strings.ReplaceAll(out, token, "[REDACTED]")
	}
	out = reBearerToken.ReplaceAllString(out, "Bearer [REDACTED]")
	out = reAuthHeader.ReplaceAllString(out, "Authorization: [REDACTED]")
	return out
}

func checkHealthz(addr string) bool {
	c := newNoRedirectClient(healthzTimeout)
	req, err := http.NewRequest(http.MethodGet, "http://"+addr+"/healthz", nil)
	if err != nil {
		return false
	}
	setHandshakeHeaders(req)
	resp, err := c.Do(req)
	if err != nil {
		return false
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return false
	}
	if len(bytes.TrimSpace(body)) > 0 {
		var h struct {
			Service string `json:"service"`
		}
		if json.Unmarshal(body, &h) == nil && h.Service != "" && h.Service != "mistral" {
			return false
		}
	}
	return true
}

func tryOnline(dataDir string, pluginMode bool, d deps, activeToken *string) (*onlineClient, bool, error) {
	addr, err := d.instanceAddr(dataDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, nil
	}
	addr = strings.TrimSpace(addr)
	if addr == "" {
		return nil, false, nil
	}
	if err := validateLoopbackAddr(addr); err != nil {
		return nil, false, errWithCode(exitRuntime, "%v", err)
	}
	if !checkHealthz(addr) {
		return nil, false, nil
	}
	token, err := d.adminToken(dataDir, pluginMode)
	if err != nil {
		return nil, false, errWithCode(exitRuntime, "读取管理台凭据失败: %v", err)
	}
	if token == "" {
		return nil, false, errWithCode(exitRuntime, "管理台凭据为空")
	}
	*activeToken = token
	return &onlineClient{
		addr:  addr,
		token: token,
		http:  newNoRedirectClient(apiTimeout),
	}, true, nil
}

func (c *onlineClient) do(method, path string, reqBody any, acceptStatus ...int) ([]byte, error) {
	body, _, err := c.doWithHeaders(method, path, reqBody, acceptStatus...)
	return body, err
}

func (c *onlineClient) doWithHeaders(method, path string, reqBody any, acceptStatus ...int) ([]byte, http.Header, error) {
	var bodyReader io.Reader
	if reqBody != nil {
		b, err := json.Marshal(reqBody)
		if err != nil {
			return nil, nil, errWithCode(exitRuntime, "编码请求失败: %v", err)
		}
		bodyReader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, "http://"+c.addr+path, bodyReader)
	if err != nil {
		return nil, nil, errWithCode(exitRuntime, "构造请求失败: %s", redactToken(err.Error(), c.token))
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	setHandshakeHeaders(req)
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, nil, errWithCode(exitRuntime, "请求实例失败: %s", redactToken(err.Error(), c.token))
	}
	defer func() { _ = resp.Body.Close() }()

	respBody, err := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes))
	if err != nil {
		return nil, nil, errWithCode(exitRuntime, "读取响应失败: %s", redactToken(err.Error(), c.token))
	}
	if len(acceptStatus) == 0 {
		acceptStatus = []int{http.StatusOK}
	}
	for _, code := range acceptStatus {
		if resp.StatusCode == code {
			return respBody, resp.Header, nil
		}
	}
	if resp.StatusCode == http.StatusUpgradeRequired {
		var errBody struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if json.Unmarshal(respBody, &errBody) == nil && errBody.Error.Code == "client_api_too_old" {
			return nil, resp.Header, errWithCode(exitRuntime, "mistralctl 版本过旧（%s），请随 mistral 一起更新或重新安装", normalizeVersionTag(app.Version))
		}
	}
	detail := redactToken(strings.TrimSpace(string(respBody)), c.token)
	if len(detail) > 512 {
		detail = detail[:512] + "..."
	}
	if resp.StatusCode == http.StatusNotFound {
		return nil, resp.Header, errWithCode(exitNotFound, "目标不存在")
	}
	if detail != "" {
		return nil, resp.Header, errWithCode(exitRuntime, "实例返回错误 (%d): %s", resp.StatusCode, detail)
	}
	return nil, resp.Header, errWithCode(exitRuntime, "实例返回错误 (%d)", resp.StatusCode)
}

func (c *onlineClient) listClients(includeAll bool) ([]ClientView, error) {
	status := "active"
	if includeAll {
		status = "all"
	}
	raw, err := c.do(http.MethodGet, "/api/v1/clients?status="+status, nil, http.StatusOK)
	if err != nil {
		return nil, err
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return []ClientView{}, nil
	}
	if trimmed[0] == '[' {
		var list []ClientView
		if err := json.Unmarshal(trimmed, &list); err != nil {
			return nil, errWithCode(exitRuntime, "解析客户端列表失败: %s", redactToken(err.Error(), c.token))
		}
		return normalizeClientViews(list), nil
	}
	var wrapped struct {
		Clients []ClientView `json:"clients"`
	}
	if err := json.Unmarshal(trimmed, &wrapped); err != nil {
		return nil, errWithCode(exitRuntime, "解析客户端列表失败: %s", redactToken(err.Error(), c.token))
	}
	return normalizeClientViews(wrapped.Clients), nil
}

func normalizeClientViews(list []ClientView) []ClientView {
	if list == nil {
		return []ClientView{}
	}
	for i := range list {
		if list[i].Scopes == nil {
			list[i].Scopes = []string{}
		}
	}
	return list
}

func (c *onlineClient) showClient(id string) (ClientView, error) {
	raw, err := c.do(http.MethodGet, "/api/v1/clients/"+url.PathEscape(id), nil, http.StatusOK)
	if err != nil {
		return ClientView{}, err
	}
	var v ClientView
	if err := json.Unmarshal(raw, &v); err != nil {
		return ClientView{}, errWithCode(exitRuntime, "解析客户端详情失败: %s", redactToken(err.Error(), c.token))
	}
	if v.Scopes == nil {
		v.Scopes = []string{}
	}
	return v, nil
}

func (c *onlineClient) renameClient(id, name string) error {
	_, err := c.do(http.MethodPatch, "/api/v1/clients/"+url.PathEscape(id), map[string]string{
		"display_name": name,
	}, http.StatusOK, http.StatusNoContent)
	return err
}

func (c *onlineClient) revokeClient(id string) error {
	_, err := c.do(http.MethodDelete, "/api/v1/clients/"+url.PathEscape(id), nil, http.StatusNoContent, http.StatusOK)
	return err
}

func (c *onlineClient) revokeBatch(req batchRevokeRequest) (int, error) {
	raw, err := c.do(http.MethodPost, "/api/v1/clients/revoke", req, http.StatusOK)
	if err != nil {
		return 0, err
	}
	var resp struct {
		Revoked int `json:"revoked"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return 0, errWithCode(exitRuntime, "解析撤销结果失败: %s", redactToken(err.Error(), c.token))
	}
	return resp.Revoked, nil
}

func (c *onlineClient) pruneClients() (int, error) {
	raw, err := c.do(http.MethodPost, "/api/v1/clients/prune", nil, http.StatusOK)
	if err != nil {
		return 0, err
	}
	var resp struct {
		Pruned int `json:"pruned"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return 0, errWithCode(exitRuntime, "解析清理结果失败: %s", redactToken(err.Error(), c.token))
	}
	return resp.Pruned, nil
}

func (c *onlineClient) getPolicy() (int, error) {
	raw, err := c.do(http.MethodGet, "/api/v1/clients/policy", nil, http.StatusOK)
	if err != nil {
		return 0, err
	}
	var resp struct {
		IdleDays int `json:"idle_days"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return 0, errWithCode(exitRuntime, "解析策略失败: %s", redactToken(err.Error(), c.token))
	}
	return resp.IdleDays, nil
}

func (c *onlineClient) setPolicy(days int) error {
	_, err := c.do(http.MethodPut, "/api/v1/clients/policy", map[string]int{
		"idle_days": days,
	}, http.StatusOK, http.StatusNoContent)
	return err
}

func (c *onlineClient) statusRaw() ([]byte, string, error) {
	body, headers, err := c.doWithHeaders(http.MethodGet, "/api/v1/status", nil, http.StatusOK)
	if err != nil {
		return nil, "", err
	}
	return body, strings.TrimSpace(headers.Get(app.HeaderServerVersion)), nil
}

func countOnline(list []ClientView) int {
	n := 0
	for _, item := range list {
		if item.Online {
			n++
		}
	}
	return n
}

type statusSummary struct {
	version             string
	serverHeaderVersion string
	addr                string
	activeClients       int
	onlineClients       int
	hasCounts           bool
}

func parseStatusSummary(raw []byte, fallbackAddr string) statusSummary {
	info := statusSummary{
		version: "-",
		addr:    fallbackAddr,
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil {
		return info
	}
	if v, ok := doc["version"].(string); ok && v != "" {
		info.version = v
	}
	if ep, ok := doc["endpoint"].(string); ok && ep != "" {
		info.addr = ep
	} else if a, ok := doc["addr"].(string); ok && a != "" {
		info.addr = a
	}
	if a, ok := asInt(doc["active_clients"]); ok {
		info.activeClients = a
		if o, ok := asInt(doc["online_clients"]); ok {
			info.onlineClients = o
		}
		info.hasCounts = true
	} else if a, ok := asInt(doc["clients_active"]); ok {
		info.activeClients = a
		if o, ok := asInt(doc["clients_online"]); ok {
			info.onlineClients = o
		}
		info.hasCounts = true
	}
	return info
}

func asInt(v any) (int, bool) {
	f, ok := v.(float64)
	if !ok {
		return 0, false
	}
	return int(f), true
}
