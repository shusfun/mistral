package app

import (
	"bufio"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestStreamTranslateColdStartViewportCloudAndPairing(t *testing.T) {
	a := fixtureApp(t)
	// Configure fixture engine as slow-load (~350ms startup) so cold-start overlap is exercised deterministically.
	if err := os.WriteFile(a.installed[1].Path, []byte("slow-load"), 0600); err != nil {
		t.Fatal(err)
	}

	var cloudCalls atomic.Int32
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"视口云端速译"}}],"usage":{"prompt_tokens":12,"completion_tokens":6}}`))
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_stream1",
		Label:    "Stream Cloud",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-secret",
		Model:    "Qwen/Qwen3-8B",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"local", "ch_stream1"}
	a.config.ColdStartFastlane = true
	a.config.Tuning.Sequences = 2
	a.mu.Unlock()

	h := a.Handler()

	// 1. Test extension pairing flow (request -> approve -> poll -> use issued extension token)
	pairReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/pair/request", strings.NewReader(`{"version":"0.2.0"}`))
	pairReq.Host = "127.0.0.1:19820"
	pairReq.Header.Set("Origin", "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm")
	pairReq.Header.Set("Content-Type", "application/json")
	pairW := httptest.NewRecorder()
	h.ServeHTTP(pairW, pairReq)
	if pairW.Code != 200 {
		t.Fatalf("pair request failed: %d %s", pairW.Code, pairW.Body.String())
	}
	var ticketResp struct {
		RequestID string `json:"request_id"`
		Code      string `json:"code"`
	}
	_ = json.Unmarshal(pairW.Body.Bytes(), &ticketResp)
	if ticketResp.RequestID == "" || len(ticketResp.Code) != 6 {
		t.Fatalf("unexpected pairing ticket: %+v", ticketResp)
	}

	approveReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/extension/pair/approve", strings.NewReader(`{"request_id":"`+ticketResp.RequestID+`"}`))
	approveReq.Host = "127.0.0.1:19820"
	approveReq.Header.Set("Authorization", "Bearer "+a.token())
	approveReq.Header.Set("Content-Type", "application/json")
	approveW := httptest.NewRecorder()
	h.ServeHTTP(approveW, approveReq)
	if approveW.Code != 200 {
		t.Fatalf("pair approve failed: %d %s", approveW.Code, approveW.Body.String())
	}

	pollReq := httptest.NewRequest("GET", "http://127.0.0.1:19820/api/v1/extension/pair/poll?request_id="+ticketResp.RequestID, nil)
	pollReq.Host = "127.0.0.1:19820"
	pollReq.Header.Set("Origin", "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm")
	pollW := httptest.NewRecorder()
	h.ServeHTTP(pollW, pollReq)
	var pollOut struct {
		Status string `json:"status"`
		Token  string `json:"token"`
	}
	_ = json.Unmarshal(pollW.Body.Bytes(), &pollOut)
	if pollOut.Status != "approved" || pollOut.Token == "" || pollOut.Token == a.token() {
		t.Fatalf("expected dedicated approved extension token, got %+v", pollOut)
	}
	extToken := pollOut.Token

	// Extension token cannot rotate manager admin token
	rotReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/token/rotate", nil)
	rotReq.Host = "127.0.0.1:19820"
	rotReq.Header.Set("Origin", "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm")
	rotReq.Header.Set("Authorization", "Bearer "+extToken)
	rotW := httptest.NewRecorder()
	h.ServeHTTP(rotW, rotReq)
	if rotW.Code != 403 || !strings.Contains(rotW.Body.String(), `"insufficient_scope"`) {
		t.Fatalf("extension token must not access admin rotate endpoint, got %d %s", rotW.Code, rotW.Body.String())
	}

	// 2. Stream translation during cold start: priority 0 (viewport) goes to cloud immediately, priority 2 waits for local engine!
	streamPayload, _ := json.Marshal(map[string]any{
		"source_lang": "en-US",
		"target_lang": "zh-CN",
		"domain":      "https://site-one.example",
		"routing":     "local-first",
		"tab_id":      11,
		"session_id":  "sess-1",
		"segments": []map[string]any{
			{"index": 0, "source": "Viewport headline.", "priority": 0},
			{"index": 1, "source": "Below the fold paragraph.", "priority": 2},
		},
	})
	streamReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(streamPayload))
	streamReq.Host = "127.0.0.1:19820"
	streamReq.Header.Set("Origin", "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm")
	streamReq.Header.Set("Authorization", "Bearer "+extToken)
	streamReq.Header.Set("Content-Type", "application/json")
	streamW := httptest.NewRecorder()
	h.ServeHTTP(streamW, streamReq)
	if streamW.Code != 200 {
		t.Fatalf("stream failed: %d %s", streamW.Code, streamW.Body.String())
	}

	gotByIdx := map[int]map[string]any{}
	sawDone := false
	scanner := bufio.NewScanner(bytes.NewReader(streamW.Body.Bytes()))
	for scanner.Scan() {
		var ev map[string]any
		if json.Unmarshal(scanner.Bytes(), &ev) == nil {
			switch ev["type"] {
			case "segment":
				gotByIdx[int(ev["index"].(float64))] = ev
			case "done":
				sawDone = true
			}
		}
	}
	if !sawDone || len(gotByIdx) != 2 {
		t.Fatalf("incomplete stream output: %s", streamW.Body.String())
	}
	if gotByIdx[0]["channel"] != "cloud" || gotByIdx[0]["translation"] != "视口云端速译" {
		t.Fatalf("expected viewport segment 0 to use cloud during cold start, got %+v", gotByIdx[0])
	}
	if gotByIdx[1]["channel"] != "local" || gotByIdx[1]["translation"] == "" {
		t.Fatalf("expected non-viewport segment 1 to use local once ready, got %+v", gotByIdx[1])
	}

	// 3. Cross-site lookup on site-two.example hits both cached translations without calling cloud or model again!
	cloudBefore := cloudCalls.Load()
	lkPayload, _ := json.Marshal(map[string]any{
		"items": []map[string]any{
			{"source": "Viewport headline.", "source_lang": "en", "target_lang": "zh-CN", "domain": "https://site-two.example"},
			{"source": "Below the fold paragraph.", "source_lang": "en", "target_lang": "zh-CN", "domain": "https://site-two.example"},
		},
	})
	lkReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/lookup", bytes.NewReader(lkPayload))
	lkReq.Host = "127.0.0.1:19820"
	lkReq.Header.Set("Origin", "chrome-extension://epficbaecbjclndbkkkdoliihpnbdejm")
	lkReq.Header.Set("Authorization", "Bearer "+extToken)
	lkReq.Header.Set("Content-Type", "application/json")
	lkW := httptest.NewRecorder()
	h.ServeHTTP(lkW, lkReq)
	if lkW.Code != 200 {
		t.Fatalf("lookup failed: %d %s", lkW.Code, lkW.Body.String())
	}
	var lkOut struct {
		Hits    int      `json:"hits"`
		Sources []string `json:"sources"`
	}
	_ = json.Unmarshal(lkW.Body.Bytes(), &lkOut)
	if lkOut.Hits != 2 || cloudCalls.Load() != cloudBefore {
		t.Fatalf("expected 2 cross-site cache hits with 0 extra cloud calls, got %+v", lkOut)
	}
}

func TestDeepLPlaceholderRoundTrip(t *testing.T) {
	src := "Click __QY0__ & visit https://example.com/docs or __QY1__."
	xml, tokens := EncodeDeepLXML(src)
	if !strings.Contains(xml, `<x id="0"/>`) || !strings.Contains(xml, `&amp;`) {
		t.Fatalf("unexpected encoded XML: %s", xml)
	}
	decoded := DecodeDeepLXML(`点击 <x id="0"/> &amp; 访问 <x id="1"></x> 或 <x id="2"/>。`, tokens)
	if !ValidTranslatedSegment(src, decoded) {
		t.Fatalf("decoded DeepL output failed placeholder validation: %q", decoded)
	}
}

func TestStreamTranslateServesLocalSegmentsByPriorityThenRequestOrder(t *testing.T) {
	a := fixtureApp(t)
	a.mu.Lock()
	a.config.Tuning.Sequences = 1
	a.mu.Unlock()
	priorities := []int{2, 2, 0, 2, 1, 0, 2, 1, 2, 0}
	segments := make([]map[string]any, len(priorities))
	for i, p := range priorities {
		segments[i] = map[string]any{"index": i, "source": "Ordered paragraph number " + string(rune('a'+i)) + ".", "priority": p}
	}
	payload, _ := json.Marshal(map[string]any{
		"source_lang": "en-US",
		"target_lang": "zh-CN",
		"domain":      "https://order.example",
		"routing":     "local-only",
		"segments":    segments,
	})
	req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload))
	req.Host = "127.0.0.1:19820"
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.Handler().ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("stream failed: %d %s", w.Code, w.Body.String())
	}
	var got []int
	scanner := bufio.NewScanner(bytes.NewReader(w.Body.Bytes()))
	for scanner.Scan() {
		var ev map[string]any
		if json.Unmarshal(scanner.Bytes(), &ev) == nil && ev["type"] == "segment" {
			if ev["translation"] == nil {
				t.Fatalf("segment failed: %+v", ev)
			}
			got = append(got, int(ev["index"].(float64)))
		}
	}
	want := []int{2, 5, 9, 4, 7, 0, 1, 3, 6, 8}
	if len(got) != len(want) {
		t.Fatalf("want %v, got %v", want, got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("want %v, got %v", want, got)
		}
	}
}

func TestStreamTranslateKeepsPlaceholdersWhenTheModelDropsThem(t *testing.T) {
	a := fixtureApp(t)
	payload, _ := json.Marshal(map[string]any{
		"source_lang": "en-US",
		"target_lang": "zh-CN",
		"domain":      "https://links.example",
		"routing":     "local-only",
		"segments":    []map[string]any{{"index": 0, "source": "__QY0__Read the __QY1__guide__QY2__ (2024) first.", "priority": 0}},
	})
	req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload))
	req.Host = "127.0.0.1:19820"
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.Handler().ServeHTTP(w, req)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"translation":"__QY0__你好 __QY1__你好__QY2__ 你好"`) {
		t.Fatalf("placeholders were not kept in place: %d %s", w.Code, w.Body.String())
	}
}

func TestStreamPriorityUpdateMovesQueuedSegmentsAhead(t *testing.T) {
	sem := newPrioritySemaphore()
	first := sem.reserve(2)
	later := []*priorityWaiter{sem.reserve(2), sem.reserve(2), sem.reserve(2)}
	a := fixtureApp(t)
	a.streamQueues = map[string]*streamPlaces{"scroll-1": {owner: "admin", places: map[int]*routeWaiter{7: {sem: sem, waiter: later[2]}}}}
	req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/priority", strings.NewReader(`{"stream_id":"scroll-1","updates":[{"index":7,"priority":0},{"index":99,"priority":0}]}`))
	req.Host = "127.0.0.1:19820"
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.Handler().ServeHTTP(w, req)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"updated":1`) {
		t.Fatalf("priority update failed: %d %s", w.Code, w.Body.String())
	}
	<-first.ready
	sem.release()
	select {
	case <-later[2].ready:
	default:
		t.Fatal("the segment scrolled into view was not served next")
	}
	select {
	case <-later[0].ready:
		t.Fatal("an offscreen segment was served out of turn")
	default:
	}
	bad := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/priority", strings.NewReader(`{"stream_id":"bad id!","updates":[{"index":1,"priority":0}]}`))
	bad.Host = "127.0.0.1:19820"
	bad.Header.Set("Authorization", "Bearer "+a.token())
	bad.Header.Set("Content-Type", "application/json")
	w = httptest.NewRecorder()
	a.Handler().ServeHTTP(w, bad)
	if w.Code != 400 {
		t.Fatalf("invalid stream id must be rejected, got %d", w.Code)
	}
}

func TestStreamTranslateRetriesOnceAfterAnEngineFault(t *testing.T) {
	a := fixtureApp(t)
	if err := os.WriteFile(a.installed[1].Path, []byte("inference-error-once"), 0600); err != nil {
		t.Fatal(err)
	}
	a.mu.Lock()
	a.config.Tuning.Sequences = 1
	a.mu.Unlock()
	localRetryDelay = 10 * time.Millisecond
	t.Cleanup(func() { localRetryDelay = time.Second })
	payload, _ := json.Marshal(map[string]any{
		"source_lang": "en-US",
		"target_lang": "zh-CN",
		"domain":      "https://retry.example",
		"routing":     "local-only",
		"segments":    []map[string]any{{"index": 0, "source": "The engine restarts once.", "priority": 0}},
	})
	req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/stream", bytes.NewReader(payload))
	req.Host = "127.0.0.1:19820"
	req.Header.Set("Authorization", "Bearer "+a.token())
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.Handler().ServeHTTP(w, req)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"completed":1,"failed":0`) {
		t.Fatalf("segment was not retried: %d %s", w.Code, w.Body.String())
	}
}
