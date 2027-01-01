package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

type rpcEventParams struct {
	Topic     string          `json:"topic"`
	RequestID string          `json:"request_id,omitempty"`
	Data      json.RawMessage `json:"data"`
}

type rpcEventNotification struct {
	JSONRPC string         `json:"jsonrpc"`
	Method  string         `json:"method"`
	Params  rpcEventParams `json:"params"`
}

func (s *sidecar) writeEvent(w io.Writer, topic, requestID string, data json.RawMessage) error {
	if len(bytes.TrimSpace(data)) == 0 {
		return nil
	}
	frame, err := json.Marshal(rpcEventNotification{
		JSONRPC: "2.0",
		Method:  "event",
		Params: rpcEventParams{
			Topic:     topic,
			RequestID: requestID,
			Data:      data,
		},
	})
	if err != nil {
		return err
	}
	frame = append(frame, '\n')
	if len(frame) > maxLineBytes {
		return errors.New("event_too_large")
	}
	s.outMu.Lock()
	defer s.outMu.Unlock()
	_, err = w.Write(frame)
	return err
}

func (s *sidecar) forwardStreamRoute(ctx context.Context, out io.Writer, reqID string, resolved resolvedRequest) (any, *rpcErrorBody) {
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
	req.Header.Set("Accept", "application/x-ndjson")
	if len(resolved.body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := s.client.Do(req)
	if err != nil {
		return nil, mapStreamTransportError(ctx, reqCtx, err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		raw, readErr := readBoundedBody(resp.Body, maxResponseBytes)
		if readErr != nil {
			return nil, &rpcErrorBody{
				Code:    codeResponseTooLarge,
				Message: "response_too_large",
				Data:    map[string]any{"reason": "response_too_large"},
			}
		}
		var parsed any
		if len(bytes.TrimSpace(raw)) > 0 {
			if json.Unmarshal(raw, &parsed) != nil {
				parsed = map[string]any{"text": string(bytes.TrimSpace(raw))}
			}
		}
		return nil, mapUpstreamHTTPError(resp.StatusCode, parsed)
	}

	reader := bufio.NewReaderSize(resp.Body, 64*1024)
	var donePayload map[string]any
	eventCount := 0
	for {
		line, tooLong, readErr := readLineBounded(reader, maxResponseBytes)
		if tooLong {
			return nil, &rpcErrorBody{
				Code:    codeResponseTooLarge,
				Message: "response_too_large",
				Data:    map[string]any{"reason": "response_too_large"},
			}
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 && json.Valid(trimmed) {
			if werr := s.writeEvent(out, "translate.stream", reqID, json.RawMessage(trimmed)); werr != nil {
				errCode := codeInternalError
				if werr.Error() == "event_too_large" {
					errCode = codeResponseTooLarge
				}
				return nil, &rpcErrorBody{
					Code:    errCode,
					Message: werr.Error(),
					Data:    map[string]any{"reason": werr.Error()},
				}
			}
			eventCount++
			var obj map[string]any
			if json.Unmarshal(trimmed, &obj) == nil {
				if kind, _ := obj["type"].(string); kind == "done" {
					donePayload = obj
				}
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return nil, mapStreamTransportError(ctx, reqCtx, readErr)
		}
	}

	if ctx.Err() != nil || reqCtx.Err() != nil {
		return nil, mapStreamTransportError(ctx, reqCtx, ctx.Err())
	}
	if donePayload != nil {
		return donePayload, nil
	}
	return map[string]any{"ok": true, "events": eventCount}, nil
}

func mapStreamTransportError(parentCtx, reqCtx context.Context, err error) *rpcErrorBody {
	if errors.Is(err, context.Canceled) || errors.Is(parentCtx.Err(), context.Canceled) {
		return &rpcErrorBody{
			Code:    codeTimeoutOrCancelled,
			Message: "request_timeout_or_cancelled",
			Data:    map[string]any{"reason": "cancelled"},
		}
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
		return &rpcErrorBody{
			Code:    codeTimeoutOrCancelled,
			Message: "request_timeout_or_cancelled",
			Data:    map[string]any{"reason": "timeout"},
		}
	}
	return &rpcErrorBody{
		Code:    codeServiceUnavailable,
		Message: "service_unreachable",
		Data:    map[string]any{"reason": "service_unreachable"},
	}
}

func (s *sidecar) runEventPump(ctx context.Context, out io.Writer) {
	backoff := 500 * time.Millisecond
	const maxBackoff = 5 * time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		received, fatal := s.consumeSSEOnce(ctx, out)
		if fatal || ctx.Err() != nil {
			return
		}
		if received {
			backoff = 500 * time.Millisecond
		}
		t := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C:
		}
		if backoff < maxBackoff {
			backoff *= 2
			if backoff > maxBackoff {
				backoff = maxBackoff
			}
		}
	}
}

func (s *sidecar) consumeSSEOnce(ctx context.Context, out io.Writer) (bool, bool) {
	baseURL, rpcErr := s.resolveBaseURL()
	if rpcErr != nil {
		return false, false
	}
	tok, err := s.loadAdminToken()
	if err != nil {
		return false, false
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/api/v1/events", nil)
	if err != nil {
		return false, false
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("X-Mistral-UI", "1")
	req.Header.Set("Accept", "text/event-stream")

	resp, err := s.client.Do(req)
	if err != nil {
		return false, false
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return false, false
	}

	reader := bufio.NewReaderSize(resp.Body, 64*1024)
	eventName := ""
	var dataLines [][]byte
	received := false

	flush := func() bool {
		if len(dataLines) == 0 {
			eventName = ""
			return true
		}
		payload := bytes.TrimSpace(bytes.Join(dataLines, []byte("\n")))
		name := strings.TrimSpace(eventName)
		if name == "" {
			name = "message"
		}
		eventName = ""
		dataLines = dataLines[:0]
		if len(payload) == 0 || !json.Valid(payload) {
			return true
		}
		if werr := s.writeEvent(out, "service."+name, "", json.RawMessage(payload)); werr != nil {
			// Oversized single SSE event is skipped; broken stdout pipe aborts pump loop.
			return werr.Error() == "event_too_large"
		}
		received = true
		return true
	}

	for {
		line, tooLong, readErr := readLineBounded(reader, maxResponseBytes)
		if tooLong {
			eventName = ""
			dataLines = dataLines[:0]
			if readErr != nil {
				return received, false
			}
			continue
		}
		trimmed := bytes.TrimRight(line, "\r")
		if len(trimmed) == 0 {
			if !flush() {
				return received, true
			}
		} else if trimmed[0] == ':' {
			// SSE keepalive comment (: ping)
			received = true
		} else if bytes.HasPrefix(trimmed, []byte("event:")) {
			eventName = strings.TrimSpace(string(trimmed[len("event:"):]))
		} else if bytes.HasPrefix(trimmed, []byte("data:")) {
			val := trimmed[len("data:"):]
			if len(val) > 0 && val[0] == ' ' {
				val = val[1:]
			}
			cp := append([]byte(nil), val...)
			dataLines = append(dataLines, cp)
		}
		if readErr != nil {
			if !flush() {
				return received, true
			}
			return received, false
		}
	}
}
