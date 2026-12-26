package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/shusfun/mistral/internal/store"
)

func configureTwoCloudsAndLocal(a *App, urlA, urlB string, order []string) (Channel, Channel) {
	chA := Channel{
		ID:       "ch_alpha",
		Label:    "Cloud A",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  urlA,
		APIKey:   "sk-alpha",
		Model:    "alpha-model",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}
	chB := Channel{
		ID:       "ch_beta",
		Label:    "Cloud B",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  urlB,
		APIKey:   "sk-beta",
		Model:    "beta-model",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}
	a.mu.Lock()
	a.config.AutoStart = false
	a.config.CacheFallbackAny = true
	a.config.Channels = []Channel{chA, chB}
	a.config.RouteOrder = order
	a.mu.Unlock()
	return chA, chB
}

func TestH2CloudFirstSkipsLocalCacheUsesOtherCloud(t *testing.T) {
	a := fixtureApp(t)
	var cloudBCalls atomic.Int32
	srvA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"云端A译文"}}]}`))
	}))
	defer srvA.Close()
	srvB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudBCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"云端B新译文"}}]}`))
	}))
	defer srvB.Close()

	chA, _ := configureTwoCloudsAndLocal(a, srvA.URL, srvB.URL, []string{"ch_beta", "local"})
	st := a.ensureTranslationStore()
	localSc := localCacheScope(a)
	if localSc == "" {
		localSc = "local:v1:fixture:policy1"
	}
	if err := st.EnqueueModelCache([]store.ModelCacheEntry{
		{
			Source:      "Only in local cache.",
			Translation: "本地旧机翻",
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "local",
			Scope:       localSc,
		},
		{
			Source:      "Cached by cloud A.",
			Translation: "云端A缓存译文",
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Channel:     "cloud",
			Scope:       channelCacheScope(chA),
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	// 1. /api/v1/translate/lookup: local-only entry MUST miss; cloud A entry MUST hit as cache_fallback.
	w := doAdminJSON(t, a, "POST", "/api/v1/translate/lookup", map[string]any{
		"items": []map[string]any{
			{"source": "Only in local cache.", "source_lang": "en", "target_lang": "zh-CN", "domain": "https://example.com"},
			{"source": "Cached by cloud A.", "source_lang": "en", "target_lang": "zh-CN", "domain": "https://example.com"},
		},
	})
	if w.Code != 200 {
		t.Fatalf("lookup status=%d body=%s", w.Code, w.Body.String())
	}
	var lk struct {
		Translations []*string `json:"translations"`
		Sources      []string  `json:"sources"`
		Hits         int       `json:"hits"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &lk); err != nil {
		t.Fatal(err)
	}
	if lk.Translations[0] != nil || lk.Sources[0] != "miss" {
		t.Fatalf("expected local cache skipped when cloud is first, got tr=%v src=%q", lk.Translations[0], lk.Sources[0])
	}
	if lk.Translations[1] == nil || *lk.Translations[1] != "云端A缓存译文" || lk.Sources[1] != "cache_fallback" {
		t.Fatalf("expected cloud A fallback hit when cloud B is first, got tr=%v src=%q", lk.Translations[1], lk.Sources[1])
	}

	// 2. /api/v1/translate/stream: local-only entry MUST call cloud B; cloud A entry MUST hit cache_fallback.
	ws := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments": []map[string]any{
			{"index": 0, "source": "Only in local cache.", "priority": 0},
			{"index": 1, "source": "Cached by cloud A.", "priority": 0},
		},
		"source_lang": "en",
		"target_lang": "zh-CN",
		"domain":      "https://example.com",
	})
	if ws.Code != 200 {
		t.Fatalf("stream status=%d body=%s", ws.Code, ws.Body.String())
	}
	events := readNDJSON(t, ws.Body.Bytes())
	var seg0, seg1 map[string]any
	for _, ev := range events {
		if ev["type"] == "segment" {
			switch idx := ev["index"].(type) {
			case float64:
				if idx == 0 {
					seg0 = ev
				} else if idx == 1 {
					seg1 = ev
				}
			}
		}
	}
	if seg0 == nil || seg0["channel"] != "cloud" || seg0["translation"] != "云端B新译文" {
		t.Fatalf("expected segment 0 translated by cloud B, got %+v", seg0)
	}
	if seg1 == nil || seg1["channel"] != "cache" || seg1["source_kind"] != "cache_fallback" || seg1["translation"] != "云端A缓存译文" {
		t.Fatalf("expected segment 1 cache_fallback from cloud A, got %+v", seg1)
	}
	if cloudBCalls.Load() < 1 {
		t.Fatalf("expected cloud B to be called at least once, got %d", cloudBCalls.Load())
	}

	// 3. Switching route_order back to local-first MUST still hit the preserved local cache entry.
	a.mu.Lock()
	a.config.RouteOrder = []string{"local", "ch_beta"}
	a.mu.Unlock()
	wl := doAdminJSON(t, a, "POST", "/api/v1/translate/lookup", map[string]any{
		"items": []map[string]any{
			{"source": "Only in local cache.", "source_lang": "en", "target_lang": "zh-CN", "domain": "https://example.com"},
		},
	})
	if wl.Code != 200 {
		t.Fatalf("local-first lookup status=%d body=%s", wl.Code, wl.Body.String())
	}
	var lkLocal struct {
		Translations []*string `json:"translations"`
		Sources      []string  `json:"sources"`
	}
	if err := json.Unmarshal(wl.Body.Bytes(), &lkLocal); err != nil {
		t.Fatal(err)
	}
	if lkLocal.Translations[0] == nil || *lkLocal.Translations[0] != "本地旧机翻" || lkLocal.Sources[0] != "local-cache" {
		t.Fatalf("expected local cache hit when local is first, got tr=%v src=%q", lkLocal.Translations[0], lkLocal.Sources[0])
	}
}

func TestH2CloudTemplateLookupAndStream(t *testing.T) {
	a := fixtureApp(t)
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"在 4.7s 内运行了 23 个测试"}}]}`))
	}))
	defer srv.Close()

	configureTwoCloudsAndLocal(a, srv.URL, srv.URL, []string{"ch_alpha", "local"})

	// Step 1: Translate "Ran 23 tests in 4.7s" via cloud stream.
	ws1 := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments":    []map[string]any{{"index": 0, "source": "Ran 23 tests in 4.7s", "priority": 0}},
		"source_lang": "en",
		"target_lang": "zh-CN",
		"domain":      "https://example.com",
	})
	if ws1.Code != 200 {
		t.Fatalf("stream1 status=%d body=%s", ws1.Code, ws1.Body.String())
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 cloud call for first sentence, got %d", calls.Load())
	}

	// Step 2: Lookup "Ran 12 tests in 1.2s" -> template hit with source "cache-template".
	wl := doAdminJSON(t, a, "POST", "/api/v1/translate/lookup", map[string]any{
		"items": []map[string]any{
			{"source": "Ran 12 tests in 1.2s", "source_lang": "en", "target_lang": "zh-CN", "domain": "https://example.com"},
		},
	})
	if wl.Code != 200 {
		t.Fatalf("lookup status=%d body=%s", wl.Code, wl.Body.String())
	}
	var lk struct {
		Translations []*string `json:"translations"`
		Sources      []string  `json:"sources"`
		Hits         int       `json:"hits"`
	}
	if err := json.Unmarshal(wl.Body.Bytes(), &lk); err != nil {
		t.Fatal(err)
	}
	if lk.Hits != 1 || lk.Translations[0] == nil || *lk.Translations[0] != "在 1.2s 内运行了 12 个测试" {
		t.Fatalf("expected template lookup hit, got hits=%d src=%v tr=%v", lk.Hits, lk.Sources, lk.Translations)
	}
	if lk.Sources[0] != "cache-template" {
		t.Fatalf("expected lookup source cache-template, got %q", lk.Sources[0])
	}

	// Step 3: Stream "Ran 12 tests in 1.2s" -> cache-template event, zero extra cloud calls.
	ws2 := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments":    []map[string]any{{"index": 0, "source": "Ran 12 tests in 1.2s", "priority": 0}},
		"source_lang": "en",
		"target_lang": "zh-CN",
		"domain":      "https://example.com",
	})
	if ws2.Code != 200 {
		t.Fatalf("stream2 status=%d body=%s", ws2.Code, ws2.Body.String())
	}
	events2 := readNDJSON(t, ws2.Body.Bytes())
	var seg map[string]any
	for _, ev := range events2 {
		if ev["type"] == "segment" {
			seg = ev
		}
	}
	if seg == nil || seg["channel"] != "cache" || seg["source_kind"] != "cache-template" || seg["translation"] != "在 1.2s 内运行了 12 个测试" {
		t.Fatalf("expected stream template hit with source_kind cache-template, got %+v", seg)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected zero additional cloud calls after template hit, got %d", calls.Load())
	}
}
