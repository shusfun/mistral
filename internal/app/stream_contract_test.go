package app

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func readNDJSON(t *testing.T, body []byte) []map[string]any {
	t.Helper()
	var events []map[string]any
	sc := bufio.NewScanner(bytes.NewReader(body))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var ev map[string]any
		if err := json.Unmarshal([]byte(line), &ev); err != nil {
			t.Fatalf("invalid NDJSON line %q: %v", line, err)
		}
		events = append(events, ev)
	}
	return events
}

func TestStreamRejectsDuplicateAndNegativeIndex(t *testing.T) {
	a := fixtureApp(t)
	// Negative index -> 400
	w := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments": []map[string]any{{"index": -1, "source": "Hello"}},
	})
	if w.Code != 400 {
		t.Fatalf("negative index want 400, got %d %s", w.Code, w.Body.String())
	}
	// Duplicate index -> 400
	w = doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments": []map[string]any{
			{"index": 2, "source": "Hello"},
			{"index": 2, "source": "World"},
		},
	})
	if w.Code != 400 {
		t.Fatalf("duplicate index want 400, got %d %s", w.Code, w.Body.String())
	}
	// Invalid stream_id -> 400 invalid_stream_id
	w = doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"stream_id": "bad!id",
		"segments":  []map[string]any{{"index": 0, "source": "Hello"}},
	})
	if w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_stream_id") {
		t.Fatalf("invalid stream_id want 400 invalid_stream_id, got %d %s", w.Code, w.Body.String())
	}
}

func TestStreamIDConflictAndTabPreemptionEvent(t *testing.T) {
	a := fixtureApp(t)
	release := make(chan struct{})
	var releaseOnce sync.Once
	closeRelease := func() { releaseOnce.Do(func() { close(release) }) }
	started := make(chan struct{}, 2)
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"完成"}}]}`))
	}))
	defer func() {
		closeRelease()
		cloudSrv.CloseClientConnections()
		cloudSrv.Close()
	}()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_conflict",
		Label:    "Conflict",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-conflict",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_conflict"}
	a.mu.Unlock()

	h := a.Handler()
	// Start stream 1 with stream_id="dup-stream-1" and tab_id=7, session_id="sess-A".
	body1, _ := json.Marshal(map[string]any{
		"stream_id":  "dup-stream-1",
		"tab_id":     7,
		"session_id": "sess-A",
		"segments":   []map[string]any{{"index": 0, "source": "Hold open"}},
	})
	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()
	req1 := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(body1)).WithContext(ctx1)
	req1.Header.Set("Authorization", "Bearer "+a.token())
	req1.Header.Set("Content-Type", "application/json")
	w1 := httptest.NewRecorder()
	done1 := make(chan struct{})
	go func() {
		defer close(done1)
		h.ServeHTTP(w1, req1)
	}()

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("stream 1 did not start")
	}

	// Conflicting stream_id MUST return 409.
	wConflict := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"stream_id": "dup-stream-1",
		"segments":  []map[string]any{{"index": 0, "source": "Another"}},
	})
	if wConflict.Code != 409 {
		t.Fatalf("conflicting stream_id want 409, got %d %s", wConflict.Code, wConflict.Body.String())
	}

	// Preempt tab_id=7 with session_id="sess-B".
	body2, _ := json.Marshal(map[string]any{
		"tab_id":     7,
		"session_id": "sess-B",
		"segments":   []map[string]any{{"index": 0, "source": "Second session"}},
	})
	req2 := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(body2))
	req2.Header.Set("Authorization", "Bearer "+a.token())
	req2.Header.Set("Content-Type", "application/json")
	w2 := httptest.NewRecorder()
	done2 := make(chan struct{})
	go func() {
		defer close(done2)
		h.ServeHTTP(w2, req2)
	}()

	select {
	case <-done1:
	case <-time.After(3 * time.Second):
		closeRelease()
		t.Fatal("preempted stream 1 did not terminate")
	}
	closeRelease()
	<-done2

	evs1 := readNDJSON(t, w1.Body.Bytes())
	sawCancelled := false
	for _, ev := range evs1 {
		if ev["type"] == "cancelled" {
			sawCancelled = true
		}
	}
	if !sawCancelled {
		t.Fatalf("preempted stream 1 must emit cancelled event, got %v", evs1)
	}
}

func TestStreamDedupsIdenticalSourceInBatchAndInflight(t *testing.T) {
	a := fixtureApp(t)
	var cloudCalls atomic.Int32
	gate := make(chan struct{})
	var gateOnce sync.Once
	closeGate := func() { gateOnce.Do(func() { close(gate) }) }
	firstEntered := make(chan struct{}, 1)
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudCalls.Add(1)
		select {
		case firstEntered <- struct{}{}:
		default:
		}
		select {
		case <-gate:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"去重译文"}}]}`))
	}))
	defer func() {
		closeGate()
		cloudSrv.CloseClientConnections()
		cloudSrv.Close()
	}()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_dedup",
		Label:    "Dedup",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-dedup",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_dedup"}
	a.mu.Unlock()

	h := a.Handler()
	var wg sync.WaitGroup
	rec1 := httptest.NewRecorder()
	rec2 := httptest.NewRecorder()

	// Two concurrent streams with duplicate sources inside batch 1 AND identical source in batch 2.
	payload1, _ := json.Marshal(map[string]any{
		"source_lang": "en",
		"target_lang": "zh-CN",
		"segments": []map[string]any{
			{"index": 0, "source": "Same sentence"},
			{"index": 1, "source": "Same sentence"},
		},
	})
	payload2, _ := json.Marshal(map[string]any{
		"source_lang": "en",
		"target_lang": "zh-CN",
		"segments": []map[string]any{
			{"index": 5, "source": "Same sentence"},
		},
	})

	wg.Add(2)
	go func() {
		defer wg.Done()
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload1))
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(rec1, req)
	}()
	select {
	case <-firstEntered:
	case <-time.After(3 * time.Second):
		closeGate()
		t.Fatal("first request never reached cloud server")
	}
	go func() {
		defer wg.Done()
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload2))
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(rec2, req)
	}()
	time.Sleep(100 * time.Millisecond)
	closeGate()
	wg.Wait()

	if calls := cloudCalls.Load(); calls != 1 {
		t.Fatalf("expected exactly 1 upstream call for duplicated batch+inflight source, got %d", calls)
	}
	evs1 := readNDJSON(t, rec1.Body.Bytes())
	gotIdx := map[int]bool{}
	for _, ev := range evs1 {
		if ev["type"] == "segment" && ev["translation"] == "去重译文" {
			gotIdx[int(ev["index"].(float64))] = true
		}
	}
	if !gotIdx[0] || !gotIdx[1] {
		t.Fatalf("batch 1 missing deduplicated results: %v", evs1)
	}
	evs2 := readNDJSON(t, rec2.Body.Bytes())
	found5 := false
	for _, ev := range evs2 {
		if ev["type"] == "segment" && int(ev["index"].(float64)) == 5 && ev["translation"] == "去重译文" {
			found5 = true
		}
	}
	if !found5 {
		t.Fatalf("batch 2 missing inflight deduplicated result: %v", evs2)
	}
}

func TestStreamErrorEventHasRouteIDAndRetryAfter(t *testing.T) {
	a := fixtureApp(t)
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "9")
		w.WriteHeader(429)
		_, _ = w.Write([]byte(`{"error":"rate limited"}`))
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_err_meta",
		Label:    "Err Meta",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-err",
		Model:    "gpt-test",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"ch_err_meta"}
	a.mu.Unlock()

	w := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments": []map[string]any{{"index": 0, "source": "Rate limit me"}},
	})
	evs := readNDJSON(t, w.Body.Bytes())
	var errEv map[string]any
	for _, ev := range evs {
		if ev["type"] == "segment" && ev["error"] != nil {
			errEv = ev
		}
	}
	if errEv == nil {
		t.Fatalf("expected error segment event, got %v", evs)
	}
	if errEv["route_id"] != "ch_err_meta" {
		t.Fatalf("error event missing route_id=ch_err_meta: %+v", errEv)
	}
	if errEv["retry_after_seconds"] != float64(9) {
		t.Fatalf("error event missing retry_after_seconds=9: %+v", errEv)
	}
}

func TestExtensionClientContract(t *testing.T) {
	a := fixtureApp(t)
	h := a.Handler()
	extOrigin := "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm"

	// 1. Capabilities contract
	capW := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/capabilities", "", map[string]string{
		"Authorization": "Bearer " + a.token(),
	})
	if capW.Code != 200 {
		t.Fatalf("capabilities failed: %d", capW.Code)
	}
	var capMap map[string]any
	_ = json.Unmarshal(capW.Body.Bytes(), &capMap)
	if _, ok := capMap["limits"]; !ok {
		t.Fatalf("capabilities missing limits: %+v", capMap)
	}

	// 2. Pairing contract (matches extension/src/manager-client.ts fields)
	pairW := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/pair/request",
		`{"client_type":"browser_extension","client_id":"epficbaecbjclndbkkkdoliihpnbdejm","client_label":"轻译浏览器扩展","extension_id":"epficbaecbjclndbkkkdoliihpnbdejm","version":"0.2.2"}`,
		map[string]string{"Origin": extOrigin, "Content-Type": "application/json"})
	if pairW.Code != 200 {
		t.Fatalf("pair request failed: %d %s", pairW.Code, pairW.Body.String())
	}
	var pairOut map[string]any
	_ = json.Unmarshal(pairW.Body.Bytes(), &pairOut)
	for _, k := range []string{"request_id", "code", "status", "expires_at"} {
		if _, ok := pairOut[k]; !ok {
			t.Fatalf("pair response missing %q: %+v", k, pairOut)
		}
	}
	reqID := pairOut["request_id"].(string)
	_ = doAdminJSON(t, a, "POST", "/api/v1/extension/pair/approve", map[string]any{"request_id": reqID})
	pollW := doReq(h, "GET", "http://127.0.0.1:19820/api/v1/extension/pair/poll?request_id="+reqID, "", map[string]string{
		"Origin": extOrigin,
	})
	var pollOut map[string]any
	_ = json.Unmarshal(pollW.Body.Bytes(), &pollOut)
	for _, k := range []string{"status", "token", "extension_version", "api_version"} {
		if _, ok := pollOut[k]; !ok {
			t.Fatalf("poll approved missing %q: %+v", k, pollOut)
		}
	}
	extToken := pollOut["token"].(string)

	// 3. Heartbeat contract
	hbW := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/extension/heartbeat", `{"version":"0.2.2"}`, map[string]string{
		"Origin":        extOrigin,
		"Authorization": "Bearer " + extToken,
		"Content-Type":  "application/json",
	})
	if hbW.Code != 200 {
		t.Fatalf("heartbeat failed: %d %s", hbW.Code, hbW.Body.String())
	}
	var hbOut map[string]any
	_ = json.Unmarshal(hbW.Body.Bytes(), &hbOut)
	for _, k := range []string{"ok", "manager_version", "extension_version", "api_version", "min_client_api_version", "routing", "default_target_lang", "cloud_configured", "routes"} {
		if _, ok := hbOut[k]; !ok {
			t.Fatalf("heartbeat missing %q: %+v", k, hbOut)
		}
	}

	// 4. Lookup contract
	lkW := doReq(h, "POST", "http://127.0.0.1:19820/api/v1/translate/lookup",
		`{"items":[{"source":"Hello","source_lang":"en","target_lang":"zh-CN","domain":"*"}],"warmup":false}`,
		map[string]string{"Origin": extOrigin, "Authorization": "Bearer " + extToken, "Content-Type": "application/json"})
	if lkW.Code != 200 {
		t.Fatalf("lookup failed: %d %s", lkW.Code, lkW.Body.String())
	}
	var lkOut map[string]any
	_ = json.Unmarshal(lkW.Body.Bytes(), &lkOut)
	for _, k := range []string{"translations", "sources", "hits", "runtime_state", "extension_version"} {
		if _, ok := lkOut[k]; !ok {
			t.Fatalf("lookup missing %q: %+v", k, lkOut)
		}
	}

	// 5. Stream contract with admin cookie (C5)
	cookieReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream",
		strings.NewReader(`{"source_lang":"en","target_lang":"zh-CN","domain":"*","routing":"local-only","segments":[{"index":0,"source":"Hello world","priority":0}]}`))
	cookieReq.Host = "127.0.0.1:19820"
	cookieReq.AddCookie(&http.Cookie{Name: "mistral_session", Value: a.token()})
	cookieReq.Header.Set("X-Mistral-UI", "1")
	cookieReq.Header.Set("Content-Type", "application/json")
	cookieW := httptest.NewRecorder()
	h.ServeHTTP(cookieW, cookieReq)
	if cookieW.Code != 200 {
		t.Fatalf("admin cookie stream failed: %d %s", cookieW.Code, cookieW.Body.String())
	}
	evs := readNDJSON(t, cookieW.Body.Bytes())
	var sawSeg, sawDone bool
	for _, ev := range evs {
		if ev["type"] == "segment" {
			sawSeg = true
		}
		if ev["type"] == "done" {
			sawDone = true
		}
	}
	if !sawSeg || !sawDone {
		t.Fatalf("stream missing segment/done events: %v", evs)
	}
}
