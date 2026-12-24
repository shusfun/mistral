package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	codeParseError     = -32700
	codeInvalidRequest = -32600
	codeMethodNotFound = -32601
	codeInternalError  = -32603

	envServiceInferURL = "BERTH_SVC_INFER_URL"
	healthTimeout      = 3 * time.Second
	maxHealthBodyBytes = 1 << 20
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
	Running bool   `json:"running"`
	URL     string `json:"url,omitempty"`
	Health  any    `json:"health,omitempty"`
	Error   string `json:"error,omitempty"`
}

type sidecar struct {
	getenv func(string) string
	client *http.Client
	outMu  sync.Mutex
}

func newSidecar(getenv func(string) string, client *http.Client) *sidecar {
	if getenv == nil {
		getenv = os.Getenv
	}
	if client == nil {
		client = &http.Client{Timeout: healthTimeout}
	}
	return &sidecar{getenv: getenv, client: client}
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
	default:
		return nil, &rpcErrorBody{Code: codeMethodNotFound, Message: fmt.Sprintf("method not found: %s", method)}
	}
}

func (s *sidecar) checkStatus(ctx context.Context) (statusResult, error) {
	rawURL := strings.TrimSpace(s.getenv(envServiceInferURL))
	if rawURL == "" {
		return statusResult{Running: false}, nil
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return statusResult{Running: false, URL: rawURL, Error: "invalid_service_url"}, nil
	}
	baseURL := strings.TrimRight(rawURL, "/")
	reqCtx, cancel := context.WithTimeout(ctx, healthTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, baseURL+"/healthz", nil)
	if err != nil {
		return statusResult{Running: false, URL: baseURL, Error: err.Error()}, nil
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return statusResult{Running: false, URL: baseURL, Error: err.Error()}, nil
	}
	defer func() { _ = resp.Body.Close() }()

	body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxHealthBodyBytes))
	var health any
	if readErr == nil && len(bytes.TrimSpace(body)) > 0 {
		if err := json.Unmarshal(body, &health); err != nil {
			snippet := strings.TrimSpace(string(body))
			if len(snippet) > 256 {
				snippet = snippet[:256]
			}
			health = map[string]any{"raw": snippet}
		}
	}

	if resp.StatusCode != http.StatusOK {
		return statusResult{
			Running: false,
			URL:     baseURL,
			Health:  health,
			Error:   fmt.Sprintf("healthz_status_%d", resp.StatusCode),
		}, nil
	}
	return statusResult{
		Running: true,
		URL:     baseURL,
		Health:  health,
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
	sc := newSidecar(os.Getenv, nil)
	if err := sc.serve(context.Background(), os.Stdin, os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "mistral-berth-sidecar: transport error: %v\n", err)
		os.Exit(1)
	}
}
