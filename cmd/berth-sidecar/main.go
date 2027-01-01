package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/shusfun/mistral/internal/app"
)

const (
	codeParseError     = -32700
	codeInvalidRequest = -32600
	codeMethodNotFound = -32601
	codeInvalidParams  = -32602
	codeInternalError  = -32603

	codeUpstreamError      = -32000
	codeServiceUnavailable = -32001
	codeTimeoutOrCancelled = -32002
	codeAuthForbidden      = -32003
	codeTooManyRequests    = -32004
	codeResponseTooLarge   = -32005

	envServiceInferURL    = "BERTH_SVC_INFER_URL"
	healthTimeout         = 5 * time.Second
	maxLineBytes          = 4 << 20
	maxResponseBytes      = (35 * (1 << 20)) / 10 // 3.5 MiB
	maxConcurrentRequests = 8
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
	Status             any            `json:"status,omitempty"`
	ErrorCode          string         `json:"error_code,omitempty"`
	ErrorParams        map[string]any `json:"error_params,omitempty"`
	Error              string         `json:"error,omitempty"`
}

type sidecar struct {
	getenv      func(string) string
	tokenLoader func(dataDir string) (string, error)
	client      *http.Client
	dataDir     string
	outMu       sync.Mutex

	sem      chan struct{}
	inflight sync.Map // requestID(string) -> context.CancelFunc
	wg       sync.WaitGroup
}

func noRedirectClient(base *http.Client) *http.Client {
	if base == nil {
		return &http.Client{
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
	return &sidecar{
		getenv: getenv,
		tokenLoader: func(dir string) (string, error) {
			return app.CtlAdminToken(dir, true)
		},
		client: noRedirectClient(client),
		sem:    make(chan struct{}, maxConcurrentRequests),
	}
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

func (s *sidecar) writeResponse(w io.Writer, resp rpcResponse) error {
	data, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	s.outMu.Lock()
	defer s.outMu.Unlock()
	_, err = w.Write(data)
	return err
}

func (s *sidecar) writeError(w io.Writer, id json.RawMessage, code int, msg string, data map[string]any) error {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	return s.writeResponse(w, rpcResponse{
		JSONRPC: "2.0",
		ID:      id,
		Error:   &rpcErrorBody{Code: code, Message: msg, Data: data},
	})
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

func (s *sidecar) resolveBaseURL() (string, *rpcErrorBody) {
	rawURL := strings.TrimSpace(s.getenv(envServiceInferURL))
	if rawURL == "" {
		return "", &rpcErrorBody{
			Code:    codeServiceUnavailable,
			Message: "service_not_running",
			Data:    map[string]any{"reason": "service_not_running"},
		}
	}
	baseURL, err := validateLoopbackServiceURL(rawURL)
	if err != nil {
		return "", &rpcErrorBody{
			Code:    codeServiceUnavailable,
			Message: "invalid_service_url",
			Data:    map[string]any{"reason": "invalid_service_url"},
		}
	}
	return baseURL, nil
}

func (s *sidecar) loadAdminToken() (string, error) {
	if strings.TrimSpace(s.dataDir) == "" {
		return "", errors.New("data_dir_missing")
	}
	tok, err := s.tokenLoader(s.dataDir)
	if err != nil {
		return "", err
	}
	tok = strings.TrimSpace(tok)
	if tok == "" {
		return "", errors.New("admin_token_empty")
	}
	return tok, nil
}

func (s *sidecar) handleStatus(ctx context.Context) statusResult {
	rawURL := strings.TrimSpace(s.getenv(envServiceInferURL))
	if rawURL == "" {
		return statusResult{Running: false}
	}
	baseURL, err := validateLoopbackServiceURL(rawURL)
	if err != nil {
		return statusResult{Running: false, ErrorCode: "invalid_service_url", Error: "invalid_service_url"}
	}

	hctx, cancel := context.WithTimeout(ctx, healthTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(hctx, http.MethodGet, baseURL+"/healthz", nil)
	if err != nil {
		return statusResult{Running: false, URL: baseURL, ErrorCode: "service_unreachable", Error: "service_unreachable"}
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return statusResult{Running: false, URL: baseURL, ErrorCode: "service_unreachable", Error: "service_unreachable"}
	}
	raw, readErr := readBoundedBody(resp.Body, maxResponseBytes)
	_ = resp.Body.Close()
	if readErr != nil {
		return statusResult{Running: false, URL: baseURL, ErrorCode: "response_too_large", Error: "response_too_large"}
	}

	var parsed any
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &parsed); err != nil {
			parsed = string(bytes.TrimSpace(raw))
		}
	}
	result := statusResult{
		Running: resp.StatusCode >= 200 && resp.StatusCode < 300,
		URL:     baseURL,
		Health:  parsed,
	}
	if m, ok := parsed.(map[string]any); ok {
		if v, ok := m["reauth_required"].(bool); ok {
			result.ReauthRequired = v
		}
		if v, ok := m["reauth_reason"].(string); ok {
			result.ReauthReason = v
		}
		if v, ok := m["credentials_pending"].(string); ok {
			result.CredentialsPending = v
		}
	}
	if !result.Running {
		result.ErrorCode = "healthz_non_ok"
		result.ErrorParams = map[string]any{"status": resp.StatusCode}
		result.Error = "healthz_non_ok"
		return result
	}

	if tok, err := s.loadAdminToken(); err == nil {
		sctx, scancel := context.WithTimeout(ctx, healthTimeout)
		defer scancel()
		sreq, err := http.NewRequestWithContext(sctx, http.MethodGet, baseURL+"/api/v1/status", nil)
		if err == nil {
			sreq.Header.Set("Authorization", "Bearer "+tok)
			sreq.Header.Set("X-Mistral-UI", "1")
			if sresp, err := s.client.Do(sreq); err == nil {
				sraw, sreadErr := readBoundedBody(sresp.Body, maxResponseBytes)
				_ = sresp.Body.Close()
				if sreadErr == nil && sresp.StatusCode == http.StatusOK {
					var statusObj map[string]any
					if json.Unmarshal(sraw, &statusObj) == nil {
						result.Status = statusObj
						if ext, ok := statusObj["extension"].(map[string]any); ok {
							if dir, ok := ext["directory"].(string); ok {
								result.ExtensionDir = strings.TrimSpace(dir)
							}
						}
					}
				}
			}
		}
	}
	return result
}

func (s *sidecar) forwardRoute(ctx context.Context, resolved resolvedRequest) (any, *rpcErrorBody) {
	baseURL, rpcErr := s.resolveBaseURL()
	if rpcErr != nil {
		return nil, rpcErr
	}
	tok, err := s.loadAdminToken()
	if err != nil {
		return nil, &rpcErrorBody{
			Code:    codeAuthForbidden,
			Message: "admin_token_unavailable",
			Data:    map[string]any{"reason": "admin_token_unavailable"},
		}
	}

	reqCtx, cancel := context.WithTimeout(ctx, resolved.timeout)
	defer cancel()

	var bodyReader io.Reader
	if len(resolved.body) > 0 {
		bodyReader = bytes.NewReader(resolved.body)
	}
	req, err := http.NewRequestWithContext(reqCtx, resolved.httpMethod, baseURL+resolved.relURL, bodyReader)
	if err != nil {
		return nil, &rpcErrorBody{Code: codeInternalError, Message: "request_build_failed"}
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("X-Mistral-UI", "1")
	if len(resolved.body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := s.client.Do(req)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, &rpcErrorBody{
				Code:    codeTimeoutOrCancelled,
				Message: "request_timeout_or_cancelled",
				Data:    map[string]any{"reason": "timeout"},
			}
		}
		return nil, &rpcErrorBody{
			Code:    codeServiceUnavailable,
			Message: "service_unreachable",
			Data:    map[string]any{"reason": "service_unreachable"},
		}
	}
	raw, readErr := readBoundedBody(resp.Body, maxResponseBytes)
	_ = resp.Body.Close()
	if readErr != nil {
		return nil, &rpcErrorBody{
			Code:    codeResponseTooLarge,
			Message: "response_too_large",
			Data:    map[string]any{"reason": "response_too_large"},
		}
	}

	if resp.StatusCode == http.StatusNoContent || len(bytes.TrimSpace(raw)) == 0 {
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			return map[string]bool{"ok": true}, nil
		}
	}

	var parsed any
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &parsed); err != nil {
			parsed = map[string]any{"text": string(bytes.TrimSpace(raw))}
		}
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, mapUpstreamHTTPError(resp.StatusCode, parsed)
	}
	return parsed, nil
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

func normalizeRequestID(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	return trimmed
}

func (s *sidecar) cancelAllInFlight() {
	s.inflight.Range(func(key, value any) bool {
		if cancel, ok := value.(context.CancelFunc); ok {
			cancel()
		}
		s.inflight.Delete(key)
		return true
	})
}

func readLineBounded(r *bufio.Reader, limit int) ([]byte, bool, error) {
	var buf []byte
	for {
		chunk, isPrefix, err := r.ReadLine()
		if len(chunk) > 0 {
			if len(buf)+len(chunk) > limit {
				for isPrefix && err == nil {
					_, isPrefix, err = r.ReadLine()
				}
				return nil, true, err
			}
			buf = append(buf, chunk...)
		}
		if !isPrefix || err != nil {
			return buf, false, err
		}
	}
}

func (s *sidecar) serve(in io.Reader, out io.Writer) error {
	reader := bufio.NewReaderSize(in, 64*1024)
	for {
		line, tooLong, readErr := readLineBounded(reader, maxLineBytes)
		if tooLong {
			if err := s.writeError(out, nil, codeInvalidRequest, "line_too_long", nil); err != nil {
				return err
			}
			if readErr != nil {
				break
			}
			continue
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			stop, err := s.handleLine(trimmed, out)
			if err != nil {
				s.cancelAllInFlight()
				s.wg.Wait()
				return err
			}
			if stop {
				s.cancelAllInFlight()
				s.wg.Wait()
				return nil
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			s.cancelAllInFlight()
			s.wg.Wait()
			return readErr
		}
	}
	s.wg.Wait()
	return nil
}

func (s *sidecar) handleLine(line []byte, out io.Writer) (bool, error) {
	var req rpcIncoming
	if err := json.Unmarshal(line, &req); err != nil {
		return false, s.writeError(out, nil, codeParseError, "parse error", nil)
	}
	if req.JSONRPC != "2.0" || strings.TrimSpace(req.Method) == "" {
		if len(req.ID) == 0 {
			return false, nil
		}
		return false, s.writeError(out, req.ID, codeInvalidRequest, "invalid request", nil)
	}

	isNotification := len(req.ID) == 0 || bytes.Equal(bytes.TrimSpace(req.ID), []byte("null"))
	if isNotification {
		switch req.Method {
		case "shutdown":
			return true, nil
		case "cancel":
			var p struct {
				RequestID json.RawMessage `json:"request_id"`
			}
			if json.Unmarshal(req.Params, &p) == nil {
				if key := normalizeRequestID(p.RequestID); key != "" {
					if val, ok := s.inflight.Load(key); ok {
						if cancel, ok := val.(context.CancelFunc); ok {
							cancel()
						}
					}
				}
			}
		}
		return false, nil
	}

	select {
	case s.sem <- struct{}{}:
	default:
		return false, s.writeError(out, req.ID, codeTooManyRequests, "too_many_requests", map[string]any{"reason": "too_many_requests"})
	}

	reqKey := normalizeRequestID(req.ID)
	ctx, cancel := context.WithCancel(context.Background())
	if reqKey != "" {
		s.inflight.Store(reqKey, cancel)
	}

	s.wg.Add(1)
	go func() {
		defer func() {
			cancel()
			if reqKey != "" {
				s.inflight.Delete(reqKey)
			}
			<-s.sem
			s.wg.Done()
		}()

		switch req.Method {
		case "mistral.status":
			res := s.handleStatus(ctx)
			_ = s.writeResponse(out, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: res})
		default:
			resolved, found, err := resolveRoute(req.Method, req.Params)
			if !found {
				_ = s.writeError(out, req.ID, codeMethodNotFound, "method not found", nil)
				return
			}
			if err != nil {
				_ = s.writeError(out, req.ID, codeInvalidParams, err.Error(), map[string]any{"reason": "invalid_params"})
				return
			}
			res, rpcErr := s.forwardRoute(ctx, resolved)
			if rpcErr != nil {
				_ = s.writeResponse(out, rpcResponse{JSONRPC: "2.0", ID: req.ID, Error: rpcErr})
				return
			}
			_ = s.writeResponse(out, rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: res})
		}
	}()
	return false, nil
}

func main() {
	var dataDir string
	flag.StringVar(&dataDir, "data-dir", "", "mistral data directory")
	flag.Parse()

	sc := newSidecar(os.Getenv, nil)
	sc.dataDir = strings.TrimSpace(dataDir)
	if err := sc.serve(os.Stdin, os.Stdout); err != nil {
		os.Exit(1)
	}
}
