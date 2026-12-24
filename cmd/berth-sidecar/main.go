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
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcErrorBody   `json:"error,omitempty"`
}

type statusResult struct {
	Running        bool   `json:"running"`
	URL            string `json:"url,omitempty"`
	ExtensionDir   string `json:"extension_dir,omitempty"`
	ReauthRequired bool   `json:"reauth_required,omitempty"`
	ReauthReason   string `json:"reauth_reason,omitempty"`
	Health         any    `json:"health,omitempty"`
	Error          string `json:"error,omitempty"`
}

type openManageResult struct {
	OK    bool   `json:"ok"`
	Path  string `json:"path,omitempty"`
	Error string `json:"error,omitempty"`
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
		s.writeError(output, json.RawMessage("null"), codeParseError, "invalid JSON-RPC frame: "+err.Error())
		return false
	}
	method := strings.TrimSpace(msg.Method)
	idTrim := bytes.TrimSpace(msg.ID)
	isNotification := len(idTrim) == 0 || bytes.Equal(idTrim, []byte("null"))
	if isNotification {
		return method == "shutdown"
	}
	if msg.JSONRPC != "" && msg.JSONRPC != "2.0" {
		s.writeError(output, idTrim, codeInvalidRequest, "unsupported jsonrpc version")
		return false
	}
	if method == "" {
		s.writeError(output, idTrim, codeInvalidRequest, "missing method")
		return false
	}

	result, rpcErr := s.dispatch(ctx, method)
	if rpcErr != nil {
		s.writeError(output, idTrim, rpcErr.Code, rpcErr.Message)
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
			return nil, &rpcErrorBody{Code: codeInternalError, Message: err.Error()}
		}
		return res, nil
	case "mistral.open_manage":
		res, err := s.openManage(ctx)
		if err != nil {
			return nil, &rpcErrorBody{Code: codeInternalError, Message: err.Error()}
		}
		return res, nil
	default:
		return nil, &rpcErrorBody{Code: codeMethodNotFound, Message: fmt.Sprintf("method not found: %s", method)}
	}
}

func (s *sidecar) openManage(ctx context.Context) (openManageResult, error) {
	rawURL := strings.TrimSpace(s.getenv(envServiceInferURL))
	if rawURL == "" {
		return openManageResult{OK: false, Error: "service_not_running"}, nil
	}
	baseURL, err := validateLoopbackServiceURL(rawURL)
	if err != nil {
		return openManageResult{OK: false, Error: "invalid_service_url"}, nil
	}
	if strings.TrimSpace(s.dataDir) == "" {
		return openManageResult{OK: false, Error: "data_dir_missing"}, nil
	}
	keyPath := filepath.Join(s.dataDir, pluginBootstrapKeyFile)
	keyFile, err := os.Open(keyPath)
	if err != nil {
		return openManageResult{OK: false, Error: "bootstrap_key_missing"}, nil
	}
	keyBytes, readErr := io.ReadAll(io.LimitReader(keyFile, maxBootstrapKeyBytes))
	_ = keyFile.Close()
	if readErr != nil {
		return openManageResult{OK: false, Error: "bootstrap_key_unreadable"}, nil
	}
	key := strings.TrimSpace(string(keyBytes))
	if len(key) < 32 {
		return openManageResult{OK: false, Error: "bootstrap_key_invalid"}, nil
	}

	reqCtx, cancel := context.WithTimeout(ctx, healthTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, baseURL+"/api/v1/session/code", nil)
	if err != nil {
		return openManageResult{OK: false, Error: err.Error()}, nil
	}
	req.Header.Set(pluginBootstrapKeyHeader, key)
	resp, err := s.client.Do(req)
	if err != nil {
		return openManageResult{OK: false, Error: "session_code_unreachable"}, nil
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return openManageResult{OK: false, Error: fmt.Sprintf("session_code_status_%d", resp.StatusCode)}, nil
	}
	var payload struct {
		Code string `json:"code"`
		Path string `json:"path"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&payload); err != nil {
		return openManageResult{OK: false, Error: "session_code_invalid_response"}, nil
	}
	if len(payload.Code) != 64 || payload.Path != "/manage/#exchange="+payload.Code {
		return openManageResult{OK: false, Error: "session_code_invalid_response"}, nil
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
		return statusResult{Running: false, URL: rawURL, ExtensionDir: extDir, Error: "invalid_service_url"}, nil
	}
	reqCtx, cancel := context.WithTimeout(ctx, healthTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, baseURL+"/healthz", nil)
	if err != nil {
		return statusResult{Running: false, URL: baseURL, ExtensionDir: extDir, Error: err.Error()}, nil
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return statusResult{Running: false, URL: baseURL, ExtensionDir: extDir, Error: err.Error()}, nil
	}
	defer func() { _ = resp.Body.Close() }()

	body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxHealthBodyBytes))
	var health any
	var reauthReq bool
	var reauthReason string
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
		}
	}

	if resp.StatusCode != http.StatusOK {
		return statusResult{
			Running:        false,
			URL:            baseURL,
			ExtensionDir:   extDir,
			ReauthRequired: reauthReq,
			ReauthReason:   reauthReason,
			Health:         health,
			Error:          fmt.Sprintf("healthz_status_%d", resp.StatusCode),
		}, nil
	}
	return statusResult{
		Running:        true,
		URL:            baseURL,
		ExtensionDir:   extDir,
		ReauthRequired: reauthReq,
		ReauthReason:   reauthReason,
		Health:         health,
	}, nil
}

func (s *sidecar) writeResult(w io.Writer, id json.RawMessage, result any) {
	if result == nil {
		result = map[string]any{}
	}
	s.writeJSONLine(w, rpcResponse{JSONRPC: "2.0", ID: id, Result: result})
}

func (s *sidecar) writeError(w io.Writer, id json.RawMessage, code int, message string) {
	s.writeJSONLine(w, rpcResponse{JSONRPC: "2.0", ID: id, Error: &rpcErrorBody{Code: code, Message: message}})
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
