package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	codeParseError     = -32700
	codeInvalidRequest = -32600
	codeMethodNotFound = -32601
	codeInternalError  = -32603

	envServiceInferURL       = "BERTH_SVC_INFER_URL"
	pluginBootstrapKeyFile   = "plugin-manage.key"
	pluginBootstrapKeyHeader = "X-Mistral-Bootstrap-Key"
	healthTimeout            = 3 * time.Second
	maxHealthBodyBytes       = 1 << 20
	maxBootstrapKeyBytes     = 4096
)

type rpcIncoming struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcErrorBody struct {
	Code    int            `json:"code"`
	Message string         `json:"message"`
	Data    map[string]any `json:"data,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcErrorBody   `json:"error,omitempty"`
}

type statusResult struct {
	Running            bool           `json:"running"`
	URL                string         `json:"url,omitempty"`
	ExtensionDir       string         `json:"extension_dir,omitempty"`
	ReauthRequired     bool           `json:"reauth_required,omitempty"`
	ReauthReason       string         `json:"reauth_reason,omitempty"`
	CredentialsPending string         `json:"credentials_pending,omitempty"`
	Health             any            `json:"health,omitempty"`
	ErrorCode          string         `json:"error_code,omitempty"`
	ErrorParams        map[string]any `json:"error_params,omitempty"`
	Error              string         `json:"error,omitempty"`
}

type openManageResult struct {
	OK          bool           `json:"ok"`
	Path        string         `json:"path,omitempty"`
	ErrorCode   string         `json:"error_code,omitempty"`
	ErrorParams map[string]any `json:"error_params,omitempty"`
	Error       string         `json:"error,omitempty"`
}

type sidecar struct {
	getenv  func(string) string
	client  *http.Client
	dataDir string
	outMu   sync.Mutex
}

func noRedirectClient(base *http.Client) *http.Client {
	if base == nil {
		return &http.Client{
			Timeout: healthTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	clone := *base
	clone.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &clone
}

func newSidecar(getenv func(string) string, client *http.Client) *sidecar {
	if getenv == nil {
		getenv = os.Getenv
	}
	return &sidecar{getenv: getenv, client: noRedirectClient(client)}
}

func validateLoopbackServiceURL(rawURL string) (string, error) {
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil {
		return "", errors.New("invalid_service_url")
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host != "localhost" {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return "", errors.New("invalid_service_url")
		}
	}
	return strings.TrimRight(rawURL, "/"), nil
}

func (s *sidecar) serve(ctx context.Context, input io.Reader, output io.Writer) error {
	reader := bufio.NewReaderSize(input, 64*1024)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		raw, err := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) > 0 {
			if s.handleFrame(ctx, trimmed, output) {
				return nil
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
	}
}

func (s *sidecar) handleFrame(ctx context.Context, raw []byte, output io.Writer) bool {
	var msg rpcIncoming
	if err := json.Unmarshal(raw, &msg); err != nil {
		s.writeError(output, json.RawMessage("null"), codeParseError, "invalid_json_rpc_frame", map[string]any{"error_code": "invalid_json_rpc_frame"})
		return false
	}
	method := strings.TrimSpace(msg.Method)
	idTrim := bytes.TrimSpace(msg.ID)
	isNotification := len(idTrim) == 0 || bytes.Equal(idTrim, []byte("null"))
	if isNotification {
		return method == "shutdown"
	}
	if msg.JSONRPC != "" && msg.JSONRPC != "2.0" {
		s.writeError(output, idTrim, codeInvalidRequest, "unsupported_jsonrpc_version", map[string]any{"error_code": "unsupported_jsonrpc_version"})
		return false
	}
	if method == "" {
		s.writeError(output, idTrim, codeInvalidRequest, "missing_method", map[string]any{"error_code": "missing_method"})
		return false
	}

	result, rpcErr := s.dispatch(ctx, method)
	if rpcErr != nil {
		s.writeError(output, idTrim, rpcErr.Code, rpcErr.Message, rpcErr.Data)
		return false
	}
	s.writeResult(output, idTrim, result)
	return false
}

func (s *sidecar) dispatch(ctx context.Context, method string) (any, *rpcErrorBody) {
	switch method {
	case "mistral.status":
		res, err := s.checkStatus(ctx)
		if err != nil {
			return nil, &rpcErrorBody{
				Code:    codeInternalError,
				Message: "status_check_failed",
				Data:    map[string]any{"error_code": "status_check_failed"},
			}
		}
		return res, nil
	case "mistral.open_manage":
		res, err := s.openManage(ctx)
		if err != nil {
			return nil, &rpcErrorBody{
				Code:    codeInternalError,
				Message: "open_manage_failed",
				Data:    map[string]any{"error_code": "open_manage_failed"},
			}
		}
		return res, nil
	default:
		return nil, &rpcErrorBody{
			Code:    codeMethodNotFound,
			Message: "method_not_found",
			Data:    map[string]any{"error_code": "method_not_found", "method": method},
		}
	}
}

func openManageFail(code string, params map[string]any) openManageResult {
	return openManageResult{
		OK:          false,
		ErrorCode:   code,
		ErrorParams: params,
		Error:       code,
	}
}

func statusFail(baseURL, extDir string, reauthReq bool, reauthReason, credPending string, health any, code string, params map[string]any) statusResult {
	return statusResult{
		Running:            false,
		URL:                baseURL,
		ExtensionDir:       extDir,
		ReauthRequired:     reauthReq,
		ReauthReason:       reauthReason,
		CredentialsPending: credPending,
		Health:             health,
		ErrorCode:          code,
		ErrorParams:        params,
		Error:              code,
	}
}

func (s *sidecar) openManage(ctx context.Context) (openManageResult, error) {
	rawURL := strings.TrimSpace(s.getenv(envServiceInferURL))
	if rawURL == "" {
		return openManageFail("service_not_running", nil), nil
	}
	baseURL, err := validateLoopbackServiceURL(rawURL)
	if err != nil {
		return openManageFail("invalid_service_url", nil), nil
	}
	if strings.TrimSpace(s.dataDir) == "" {
		return openManageFail("data_dir_missing", nil), nil
	}
	keyPath := filepath.Join(s.dataDir, pluginBootstrapKeyFile)
	keyFile, err := os.Open(keyPath)
	if err != nil {
		return openManageFail("bootstrap_key_missing", nil), nil
	}
	keyBytes, readErr := io.ReadAll(io.LimitReader(keyFile, maxBootstrapKeyBytes))
	_ = keyFile.Close()
	if readErr != nil {
		return openManageFail("bootstrap_key_unreadable", nil), nil
	}
	key := strings.TrimSpace(string(keyBytes))
	if len(key) < 32 {
		return openManageFail("bootstrap_key_invalid", nil), nil
	}

	reqCtx, cancel := context.WithTimeout(ctx, healthTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, baseURL+"/api/v1/session/code", nil)
	if err != nil {
		return openManageFail("invalid_service_url", nil), nil
	}
	req.Header.Set(pluginBootstrapKeyHeader, key)
	resp, err := s.client.Do(req)
	if err != nil {
		return openManageFail("service_unreachable", nil), nil
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return openManageFail("session_code_rejected", map[string]any{"status": resp.StatusCode}), nil
	}
	var payload struct {
		Code string `json:"code"`
		Path string `json:"path"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&payload); err != nil {
		return openManageFail("session_code_invalid_response", nil), nil
	}
	if len(payload.Code) != 64 || payload.Path != "/manage/#exchange="+payload.Code {
		return openManageFail("session_code_invalid_response", nil), nil
	}
	return openManageResult{OK: true, Path: payload.Path}, nil
}

func (s *sidecar) resolvedExtensionDir() string {
	if strings.TrimSpace(s.dataDir) == "" {
		return ""
	}
	cand := filepath.Join(filepath.Dir(s.dataDir), "extension")
	if _, err := os.Stat(filepath.Join(cand, "manifest.json")); err == nil {
		return cand
	}
	return ""
}

func (s *sidecar) checkStatus(ctx context.Context) (statusResult, error) {
	extDir := s.resolvedExtensionDir()
	rawURL := strings.TrimSpace(s.getenv(envServiceInferURL))
	if rawURL == "" {
		return statusResult{Running: false, ExtensionDir: extDir}, nil
	}
	baseURL, err := validateLoopbackServiceURL(rawURL)
	if err != nil {
		return statusFail(rawURL, extDir, false, "", "", nil, "invalid_service_url", nil), nil
	}
	reqCtx, cancel := context.WithTimeout(ctx, healthTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, baseURL+"/healthz", nil)
	if err != nil {
		return statusFail(baseURL, extDir, false, "", "", nil, "invalid_service_url", nil), nil
	}
	resp, err := s.client.Do(req)
	if err != nil {
		params := map[string]any{}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
			params["timeout"] = true
		}
		if len(params) == 0 {
			params = nil
		}
		return statusFail(baseURL, extDir, false, "", "", nil, "service_unreachable", params), nil
	}
	defer func() { _ = resp.Body.Close() }()

	body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxHealthBodyBytes))
	var health any
	var reauthReq bool
	var reauthReason string
	var credPending string
	if readErr == nil && len(bytes.TrimSpace(body)) > 0 {
		if err := json.Unmarshal(body, &health); err != nil {
			snippet := strings.TrimSpace(string(body))
			if len(snippet) > 256 {
				snippet = snippet[:256]
			}
			health = map[string]any{"raw": snippet}
		} else if hm, ok := health.(map[string]any); ok {
			if v, ok := hm["reauth_required"].(bool); ok {
				reauthReq = v
			}
			if v, ok := hm["reauth_reason"].(string); ok {
				reauthReason = v
			}
			if v, ok := hm["credentials_pending"].(string); ok {
				credPending = strings.TrimSpace(v)
			}
		}
	}

	if resp.StatusCode != http.StatusOK {
		return statusFail(baseURL, extDir, reauthReq, reauthReason, credPending, health, "healthz_non_ok", map[string]any{"status": resp.StatusCode}), nil
	}
	return statusResult{
		Running:            true,
		URL:                baseURL,
		ExtensionDir:       extDir,
		ReauthRequired:     reauthReq,
		ReauthReason:       reauthReason,
		CredentialsPending: credPending,
		Health:             health,
	}, nil
}

func (s *sidecar) writeResult(w io.Writer, id json.RawMessage, result any) {
	if result == nil {
		result = map[string]any{}
	}
	s.writeJSONLine(w, rpcResponse{JSONRPC: "2.0", ID: id, Result: result})
}

func (s *sidecar) writeError(w io.Writer, id json.RawMessage, code int, message string, data map[string]any) {
	s.writeJSONLine(w, rpcResponse{JSONRPC: "2.0", ID: id, Error: &rpcErrorBody{Code: code, Message: message, Data: data}})
}

func (s *sidecar) writeJSONLine(w io.Writer, msg rpcResponse) {
	data, err := json.Marshal(msg)
	if err != nil {
		return
	}
	data = append(data, '\n')
	s.outMu.Lock()
	_, _ = w.Write(data)
	s.outMu.Unlock()
}

func main() {
	fs := flag.NewFlagSet("mistral-berth-sidecar", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	dataDir := fs.String("data-dir", "", "mistral plugin data directory")
	if err := fs.Parse(os.Args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			os.Exit(0)
		}
		fmt.Fprintf(os.Stderr, "mistral-berth-sidecar: invalid args: %v\n", err)
		os.Exit(2)
	}
	sc := newSidecar(os.Getenv, nil)
	sc.dataDir = strings.TrimSpace(*dataDir)
	if err := sc.serve(context.Background(), os.Stdin, os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "mistral-berth-sidecar: transport error: %v\n", err)
		os.Exit(1)
	}
}
