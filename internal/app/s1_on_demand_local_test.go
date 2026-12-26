package app

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func engineStartCount(a *App) int {
	b, err := os.ReadFile(filepath.Join(a.dataDir, "hf-cache", "starts"))
	if err != nil {
		return 0
	}
	n := 0
	for _, line := range strings.Split(string(b), "\n") {
		if strings.TrimSpace(line) != "" {
			n++
		}
	}
	return n
}

func configureCloudFirstWithLocalBackup(a *App, cloudURL string) {
	a.mu.Lock()
	a.config.AutoStart = true
	a.config.Channels = []Channel{{
		ID:       "ch_cloud",
		Label:    "Cloud Primary",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudURL,
		APIKey:   "sk-test",
		Model:    "test-model",
		Enabled:  true,
		Params:   ChannelParams{Temperature: 0, MaxTokens: 0, DisableThinking: true},
	}}
	a.config.RouteOrder = []string{"ch_cloud", "local"}
	a.config.ColdStartFastlane = true
	a.mu.Unlock()
}

func TestS1CloudFirstDoesNotWarmLocalOnLookupOrStream(t *testing.T) {
	a := fixtureApp(t)
	var cloudCalls atomic.Int32
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"云端译文"}}]}`))
	}))
	defer cloudSrv.Close()

	configureCloudFirstWithLocalBackup(a, cloudSrv.URL)

	// 1. Lookup cache miss must NOT warm local when cloud is first and available.
	w := doAdminJSON(t, a, "POST", "/api/v1/translate/lookup", map[string]any{
		"items": []map[string]any{{
			"source":      "Cloud first lookup miss.",
			"source_lang": "en",
			"target_lang": "zh-CN",
			"domain":      "https://example.com",
		}},
	})
	if w.Code != 200 {
		t.Fatalf("lookup status=%d body=%s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"runtime_state":"stopped"`) {
		t.Fatalf("expected runtime_state stopped when cloud is first and available, got %s", w.Body.String())
	}
	time.Sleep(150 * time.Millisecond)
	if n := engineStartCount(a); n != 0 {
		t.Fatalf("expected 0 local engine starts after lookup, got %d", n)
	}
	if st := a.stateSnapshot().State; st != "stopped" {
		t.Fatalf("expected local state stopped after lookup, got %s", st)
	}

	// 2. Stream translation served by cloud must NOT warm local.
	ws := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments": []map[string]any{
			{"index": 0, "source": "First cloud segment.", "priority": 0},
			{"index": 1, "source": "Second cloud segment.", "priority": 1},
		},
		"source_lang": "en",
		"target_lang": "zh-CN",
		"domain":      "https://example.com",
	})
	if ws.Code != 200 {
		t.Fatalf("stream status=%d body=%s", ws.Code, ws.Body.String())
	}
	events := readNDJSON(t, ws.Body.Bytes())
	gotCloud := 0
	for _, ev := range events {
		if ev["type"] == "stage" && ev["state"] == "loading" {
			t.Fatalf("unexpected loading stage event when cloud succeeded: %+v", ev)
		}
		if ev["type"] == "segment" && ev["channel"] == "cloud" {
			gotCloud++
		}
	}
	if gotCloud != 2 {
		t.Fatalf("expected 2 cloud segment events, got %d (events=%+v)", gotCloud, events)
	}
	time.Sleep(150 * time.Millisecond)
	if n := engineStartCount(a); n != 0 {
		t.Fatalf("expected 0 local engine starts after cloud stream, got %d", n)
	}
	if cloudCalls.Load() < 2 {
		t.Fatalf("expected cloud server called >=2 times, got %d", cloudCalls.Load())
	}
}

func TestS1Cloud500FallsBackToLocalAndWarmsOnce(t *testing.T) {
	a := fixtureApp(t)
	var cloudCalls atomic.Int32
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudCalls.Add(1)
		http.Error(w, "upstream down", http.StatusInternalServerError)
	}))
	defer cloudSrv.Close()

	configureCloudFirstWithLocalBackup(a, cloudSrv.URL)

	// Two segments both fail cloud with 500 -> local warms ONCE and translates both.
	ws := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments": []map[string]any{
			{"index": 0, "source": "Fallback one.", "priority": 0},
			{"index": 1, "source": "Fallback two.", "priority": 1},
		},
		"source_lang": "en",
		"target_lang": "zh-CN",
		"domain":      "https://example.com",
	})
	if ws.Code != 200 {
		t.Fatalf("stream status=%d body=%s", ws.Code, ws.Body.String())
	}
	events := readNDJSON(t, ws.Body.Bytes())
	gotLocal := 0
	for _, ev := range events {
		if ev["type"] == "segment" && ev["channel"] == "local" && ev["translation"] == "你好" {
			gotLocal++
		}
	}
	if gotLocal != 2 {
		t.Fatalf("expected 2 local fallback translations, got %d (events=%+v)", gotLocal, events)
	}
	if n := engineStartCount(a); n != 1 {
		t.Fatalf("expected local engine started exactly once, got %d", n)
	}
	if cloudCalls.Load() == 0 {
		t.Fatalf("expected cloud to be tried before falling back to local")
	}
	a.stopEngine()
}

func TestS1CloudCooldownOrOpenWarmsLocalAsFirstAvailable(t *testing.T) {
	for _, mode := range []string{"cooldown", "failed"} {
		t.Run(mode, func(t *testing.T) {
			a := fixtureApp(t)
			configureCloudFirstWithLocalBackup(a, "http://127.0.0.1:1")
			br := a.ensureBreakers()
			if mode == "cooldown" {
				br.recordTransientDetail("ch_cloud", "cloud_rate_limited", "429", 30*time.Second)
			} else {
				br.recordPermanentDetail("ch_cloud", "cloud_auth_rejected", "401")
			}

			w := doAdminJSON(t, a, "POST", "/api/v1/translate/lookup", map[string]any{
				"items": []map[string]any{{
					"source":      "Cloud unavailable warmup.",
					"source_lang": "en",
					"target_lang": "zh-CN",
					"domain":      "https://example.com",
				}},
			})
			if w.Code != 200 {
				t.Fatalf("lookup status=%d body=%s", w.Code, w.Body.String())
			}
			if !strings.Contains(w.Body.String(), `"runtime_state":"loading"`) {
				t.Fatalf("expected runtime_state loading when cloud is %s, got %s", mode, w.Body.String())
			}
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				if a.stateSnapshot().State == "running" {
					break
				}
				time.Sleep(30 * time.Millisecond)
			}
			if a.stateSnapshot().State != "running" {
				t.Fatalf("expected local engine running when cloud is %s, got %+v", mode, a.stateSnapshot())
			}
			a.stopEngine()
		})
	}
}

func TestS1LocalFirstKeepsWarmupAndFastlaneBehavior(t *testing.T) {
	a := fixtureApp(t)
	if err := os.WriteFile(a.installed[1].Path, []byte("slow-load"), 0600); err != nil {
		t.Fatal(err)
	}
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"快通道云端"}}]}`))
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.AutoStart = true
	a.config.ColdStartFastlane = true
	a.config.Channels = []Channel{{
		ID:       "ch_cloud",
		Label:    "Cloud Backup",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test",
		Model:    "test-model",
		Enabled:  true,
		Params:   ChannelParams{Temperature: 0, MaxTokens: 0, DisableThinking: true},
	}}
	a.config.RouteOrder = []string{"local", "ch_cloud"}
	a.mu.Unlock()

	ws := doAdminJSON(t, a, "POST", "/api/v1/translate/stream", map[string]any{
		"segments": []map[string]any{
			{"index": 0, "source": "Viewport fastlane.", "priority": 0},
			{"index": 1, "source": "Background local.", "priority": 2},
		},
		"source_lang": "en",
		"target_lang": "zh-CN",
		"domain":      "https://example.com",
	})
	if ws.Code != 200 {
		t.Fatalf("stream status=%d body=%s", ws.Code, ws.Body.String())
	}
	events := readNDJSON(t, ws.Body.Bytes())
	var seg0Ch, seg1Ch string
	sawLoading := false
	for _, ev := range events {
		if ev["type"] == "stage" && ev["state"] == "loading" {
			sawLoading = true
		}
		if ev["type"] == "segment" {
			if idx, ok := ev["index"].(float64); ok {
				if idx == 0 {
					seg0Ch, _ = ev["channel"].(string)
				} else if idx == 1 {
					seg1Ch, _ = ev["channel"].(string)
				}
			}
		}
	}
	if !sawLoading {
		t.Fatalf("expected loading stage event when local is first, events=%+v", events)
	}
	if seg0Ch != "cloud" {
		t.Fatalf("expected priority 0 viewport segment via fastlane cloud, got %q", seg0Ch)
	}
	if seg1Ch != "local" {
		t.Fatalf("expected priority 2 segment via local, got %q", seg1Ch)
	}
	a.stopEngine()
}

func TestS1ExplicitLocalFirstWarmsEvenWhenCloudIsFirst(t *testing.T) {
	a := fixtureApp(t)
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"云端译文"}}]}`))
	}))
	defer cloudSrv.Close()

	configureCloudFirstWithLocalBackup(a, cloudSrv.URL)

	w := doAdminJSON(t, a, "POST", "/api/v1/translate/lookup", map[string]any{
		"routing": "local-first",
		"items": []map[string]any{{
			"source":      "Explicit local-first lookup.",
			"source_lang": "en",
			"target_lang": "zh-CN",
			"domain":      "https://example.com",
		}},
	})
	if w.Code != 200 {
		t.Fatalf("lookup status=%d body=%s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"runtime_state":"loading"`) {
		t.Fatalf("expected runtime_state loading for explicit local-first, got %s", w.Body.String())
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if a.stateSnapshot().State == "running" {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if a.stateSnapshot().State != "running" {
		t.Fatalf("expected local engine running for explicit local-first, got %+v", a.stateSnapshot())
	}
	a.stopEngine()
}
