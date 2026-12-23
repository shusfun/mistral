package app

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestSSEIdlePingDiffAndBufferingHeader(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	origPing := ssePingInterval
	ssePingInterval = 1100 * time.Millisecond
	defer func() { ssePingInterval = origPing }()

	ctx, cancel := context.WithTimeout(context.Background(), 2600*time.Millisecond)
	defer cancel()
	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	req, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+"/api/v1/events", nil)
	req.Header.Set("Authorization", "Bearer "+a.token())
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	if resp.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("expected X-Accel-Buffering: no, got %q", resp.Header.Get("X-Accel-Buffering"))
	}

	statusEvents := 0
	pings := 0
	sc := bufio.NewScanner(resp.Body)
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "event: status") {
			statusEvents++
		} else if line == ": ping" {
			pings++
		}
	}
	if statusEvents != 1 {
		t.Fatalf("idle SSE should only emit 1 initial status snapshot, got %d", statusEvents)
	}
	if pings < 1 {
		t.Fatalf("idle SSE should emit ': ping' keepalive, got %d", pings)
	}
}

func TestDiagnosticsAndLogsUTF8TailAndEmptyToken(t *testing.T) {
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	// Write > 64 KiB log with multi-byte UTF-8 Chinese characters spanning the exact 64 KiB boundary.
	line := "日志内容中文测试数据一二三四五六七八九十\n"
	content := strings.Repeat(line, 2000)
	if err := os.WriteFile(filepath.Join(dir, "manager.log"), []byte(content), 0600); err != nil {
		t.Fatal(err)
	}

	// Empty token MUST NOT insert [redacted] between every character!
	a.mu.Lock()
	origTok := a.config.Token
	a.config.Token = ""
	a.mu.Unlock()
	diagRaw := a.exportDiagnostics().(map[string]any)
	logs := diagRaw["logs"].(string)
	if strings.Contains(logs, "[redacted]") {
		t.Fatalf("empty token must not insert [redacted] into diagnostics logs")
	}
	if !utf8.ValidString(logs) {
		t.Fatalf("diagnostics log tail truncated a multi-byte UTF-8 character")
	}
	if logs != "" && !strings.HasPrefix(logs, "日志") {
		t.Fatalf("diagnostics log tail should start at a line boundary, got prefix %q", logs[:min(len(logs), 32)])
	}
	a.mu.Lock()
	a.config.Token = origTok
	a.mu.Unlock()

	// /api/v1/logs must also preserve UTF-8 and line boundary.
	w := doReq(a.Handler(), "GET", "http://127.0.0.1:19820/api/v1/logs", "", map[string]string{
		"Authorization": "Bearer " + a.token(),
	})
	var out struct {
		Logs string `json:"logs"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	if !utf8.ValidString(out.Logs) || !strings.HasPrefix(out.Logs, "日志") {
		t.Fatalf("managerLogs tail invalid UTF-8 or mid-line start: valid=%v", utf8.ValidString(out.Logs))
	}
}
