package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// TestProbeOverrideDoesNotPersistOrTouchBreaker 验证 C2 情况 ③：带 id 且带覆盖字段时不落盘、不改熔断、沿用旧 Key。
func TestProbeOverrideDoesNotPersistOrTouchBreaker(t *testing.T) {
	var seenAuth atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth.Store(r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"ov-model"}]}`))
		case "/v1/chat/completions":
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"覆盖译文"}}]}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	a, statePath := newDraftApp(t)
	save := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label": "Saved", "kind": "llm", "protocol": "openai_chat",
			"base_url": srv.URL, "api_key": "sk-saved-key-999", "model": "saved-model",
		},
	})
	var saved struct {
		OK      bool        `json:"ok"`
		Channel ChannelView `json:"channel"`
	}
	if err := json.Unmarshal(save.Body.Bytes(), &saved); err != nil || saved.Channel.ID == "" {
		t.Fatalf("save failed: %d %s", save.Code, save.Body.String())
	}
	if !saved.OK {
		t.Fatalf("save response missing ok:true: %s", save.Body.String())
	}
	a.ensureBreakers().recordPermanent(saved.Channel.ID, "cloud_auth_rejected")
	before := readState(t, statePath)

	// models 带覆盖字段且 api_key 留空：应沿用已保存 Key，返回 {ok, models} 且不带 channel、不改 state.json。
	mRec := doAdminJSON(t, a, "POST", "/api/v1/channels/models", map[string]any{
		"id": saved.Channel.ID, "base_url": srv.URL + "/v1", "api_key": "",
	})
	if mRec.Code != 200 {
		t.Fatalf("override models failed: %d %s", mRec.Code, mRec.Body.String())
	}
	var mOut struct {
		OK      bool           `json:"ok"`
		Models  *ChannelModels `json:"models"`
		Channel *ChannelView   `json:"channel"`
	}
	if err := json.Unmarshal(mRec.Body.Bytes(), &mOut); err != nil {
		t.Fatal(err)
	}
	if !mOut.OK || mOut.Models == nil || mOut.Channel != nil {
		t.Fatalf("override models should return {ok, models} without channel, got: %s", mRec.Body.String())
	}
	if got, _ := seenAuth.Load().(string); got != "Bearer sk-saved-key-999" {
		t.Fatalf("override with empty api_key should keep saved key, got %q", got)
	}

	// test 带覆盖字段：不改熔断、不写 state.json、不带 channel。
	tRec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{
		"id": saved.Channel.ID, "protocol": "openai_chat", "model": "ov-model",
	})
	if tRec.Code != 200 {
		t.Fatalf("override test failed: %d %s", tRec.Code, tRec.Body.String())
	}
	var tOut map[string]any
	_ = json.Unmarshal(tRec.Body.Bytes(), &tOut)
	if _, hasChannel := tOut["channel"]; hasChannel {
		t.Fatalf("override test must not return channel: %s", tRec.Body.String())
	}
	if h := a.ensureBreakers().snapshot(saved.Channel.ID, true); h.State != "failed" {
		t.Fatalf("override test must not reset breaker, got %+v", h)
	}
	if after := readState(t, statePath); string(before) != string(after) {
		t.Fatalf("override probe must not modify state.json")
	}
}

// TestProbeInFlightStaleWritebackRejected 验证在途请求期间渠道被改或被删时的写回守卫（C2 #1）。
func TestProbeInFlightStaleWritebackRejected(t *testing.T) {
	// 子用例 1：models 在途期间渠道配置被修改，旧结果丢弃不写回。
	t.Run("modified during models fetch", func(t *testing.T) {
		started := make(chan struct{}, 2)
		release := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			started <- struct{}{}
			<-release
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"stale-model"}]}`))
		}))
		defer srv.Close()

		a, _ := newDraftApp(t)
		save := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
			"channel": map[string]any{
				"label": "M", "kind": "llm", "protocol": "openai_chat",
				"base_url": srv.URL, "api_key": "sk-old-1", "model": "m1",
			},
		})
		var saved struct {
			Channel ChannelView `json:"channel"`
		}
		_ = json.Unmarshal(save.Body.Bytes(), &saved)

		done := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			done <- doAdminJSON(t, a, "POST", "/api/v1/channels/models", map[string]any{"id": saved.Channel.ID})
		}()
		<-started
		// 修改 Key
		doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
			"channel": map[string]any{
				"id": saved.Channel.ID, "label": "M", "kind": "llm", "protocol": "openai_chat",
				"base_url": srv.URL, "api_key": "sk-new-2", "model": "m1",
			},
		})
		close(release)
		rec := <-done
		if rec.Code != 200 {
			t.Fatalf("expected 200 with discarded writeback, got %d %s", rec.Code, rec.Body.String())
		}
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		if _, has := out["channel"]; has {
			t.Fatalf("stale models result must not write back or return channel: %s", rec.Body.String())
		}
		a.mu.Lock()
		models := a.config.Channels[0].Models
		a.mu.Unlock()
		if models != nil {
			t.Fatalf("stale models must not be persisted into channel, got %+v", models)
		}
	})

	// 子用例 2：test 在途期间渠道被删除，返回 404 channel_not_found。
	t.Run("deleted during test", func(t *testing.T) {
		started := make(chan struct{}, 2)
		release := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			started <- struct{}{}
			<-release
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"stale translation"}}]}`))
		}))
		defer srv.Close()

		a, statePath := newDraftApp(t)
		save := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
			"channel": map[string]any{
				"label": "T", "kind": "llm", "protocol": "openai_chat",
				"base_url": srv.URL, "api_key": "sk-old-1", "model": "m1",
			},
		})
		var saved struct {
			Channel ChannelView `json:"channel"`
		}
		_ = json.Unmarshal(save.Body.Bytes(), &saved)

		done := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			done <- doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": saved.Channel.ID})
		}()
		<-started
		doAdminJSON(t, a, "POST", "/api/v1/channels/delete", map[string]any{"id": saved.Channel.ID})
		afterDelete := readState(t, statePath)
		close(release)
		rec := <-done
		if rec.Code != 404 || !strings.Contains(rec.Body.String(), "channel_not_found") {
			t.Fatalf("expected 404 channel_not_found, got %d %s", rec.Code, rec.Body.String())
		}
		if after := readState(t, statePath); string(afterDelete) != string(after) {
			t.Fatalf("deleted channel probe must not save state.json")
		}
	})
}

// TestNonCurrentModelTestDoesNotAffectBreaker 验证非当前模型的测试不影响熔断器（#2）。
func TestNonCurrentModelTestDoesNotAffectBreaker(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(401)
		_, _ = w.Write([]byte(`{"error":"bad key for other model"}`))
	}))
	defer srv.Close()

	a, _ := newDraftApp(t)
	save := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label": "C", "kind": "llm", "protocol": "openai_chat",
			"base_url": srv.URL, "api_key": "sk-ok-key", "model": "current-m",
		},
	})
	var saved struct {
		Channel ChannelView `json:"channel"`
	}
	_ = json.Unmarshal(save.Body.Bytes(), &saved)

	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{
		"id": saved.Channel.ID, "model": "other-m",
	})
	if rec.Code != 200 {
		t.Fatalf("test failed: %d %s", rec.Code, rec.Body.String())
	}
	if h := a.ensureBreakers().snapshot(saved.Channel.ID, true); h.State != "ok" {
		t.Fatalf("testing non-current model must not trip breaker, got %+v", h)
	}
}

// TestAutoProbeContinuesOn401AndPrioritizesErrors 验证 #3、#9、#10、#14。
func TestAutoProbeContinuesOn401AndPrioritizesErrors(t *testing.T) {
	const secret = "sk-auto-probe-secret-7788"
	longTail := strings.Repeat("字", 250)
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		switch r.URL.Path {
		case "/v1/messages":
			w.WriteHeader(401)
			_, _ = w.Write([]byte(`{"error":"invalid x-api-key ` + secret + ` ` + longTail + `"}`))
		case "/v1/chat/completions":
			w.WriteHeader(200)
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"回退成功"}}]}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	a, _ := newDraftApp(t)
	ch := Channel{
		ID: "ch_auto_401", Label: "A", Kind: "llm", Protocol: "auto",
		BaseURL: srv.URL, APIKey: secret, Model: "claude-3-5-sonnet", Enabled: true,
		Params: defaultChannelParams(),
	}
	a.mu.Lock()
	a.config.Channels = []Channel{ch}
	a.config.RouteOrder = []string{ch.ID}
	a.mu.Unlock()

	got, proto, err := a.translateViaChannel(httptest.NewRequest("GET", "/", nil).Context(), ch, "claude-3-5-sonnet", "Hello", "zh-CN", "")
	if err != nil || proto != "openai_chat" || got != "回退成功" {
		t.Fatalf("auto mode must continue after 401 and succeed on openai_chat, got (%q, %q, %v)", got, proto, err)
	}
	if hits.Load() < 2 {
		t.Fatalf("expected at least 2 protocol attempts, got %d", hits.Load())
	}

	// 全部失败：anthropic 401，openai 404，gemini 500 -> 主错误应为 cloud_auth_rejected，不含 protocol，attempts 齐全，detail 擦 Key 且 ≤200 rune。
	srvFail := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/messages":
			w.WriteHeader(401)
			_, _ = w.Write([]byte(`{"error":"bad key ` + secret + ` ` + longTail + `"}`))
		case "/v1/chat/completions", "/v1/responses":
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`endpoint missing`))
		case "/v1beta/models/claude-3-5-sonnet:generateContent":
			w.WriteHeader(500)
			_, _ = w.Write([]byte(`server boom`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srvFail.Close()

	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{
		"kind": "llm", "protocol": "auto", "base_url": srvFail.URL, "api_key": secret, "model": "claude-3-5-sonnet",
	})
	var out struct {
		OK       bool   `json:"ok"`
		Protocol string `json:"protocol"`
		Error    string `json:"error"`
		Detail   string `json:"detail"`
		Attempts []struct {
			Protocol string `json:"protocol"`
			Error    string `json:"error"`
		} `json:"attempts"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.OK || out.Protocol != "" || out.Error != "cloud_auth_rejected" {
		t.Fatalf("expected failure without protocol and primary error cloud_auth_rejected, got %s", rec.Body.String())
	}
	if len(out.Attempts) < 3 {
		t.Fatalf("expected attempts list in auto failure, got %s", rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), secret) {
		t.Fatalf("response leaked secret: %s", rec.Body.String())
	}
	if len([]rune(out.Detail)) > 200 || out.Detail == "" {
		t.Fatalf("detail must be non-empty and <=200 runes, got len=%d %q", len([]rune(out.Detail)), out.Detail)
	}

	// fetchChannelModels 在 auto 模式下遇 401/500/404 继续试完全部协议，按 401/400 > 5xx > 404 选主错误。
	srvModelsFail := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			if r.Header.Get("x-api-key") != "" {
				w.WriteHeader(401)
				_, _ = w.Write([]byte(`{"error":"bad key ` + secret + `"}`))
				return
			}
			w.WriteHeader(500)
			_, _ = w.Write([]byte(`{"error":"openai models boom"}`))
		case "/v1beta/models":
			w.WriteHeader(404)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srvModelsFail.Close()
	mRec := doAdminJSON(t, a, "POST", "/api/v1/channels/models", map[string]any{
		"kind": "llm", "protocol": "auto", "base_url": srvModelsFail.URL, "api_key": secret, "model": "claude-3-5-sonnet",
	})
	if mRec.Code != 502 || !strings.Contains(mRec.Body.String(), "cloud_auth_rejected") {
		t.Fatalf("fetchChannelModels auto failure should pick cloud_auth_rejected, got %d %s", mRec.Code, mRec.Body.String())
	}
	if strings.Contains(mRec.Body.String(), secret) {
		t.Fatalf("models error leaked secret: %s", mRec.Body.String())
	}
	var mFail struct {
		Attempts []struct {
			Protocol string `json:"protocol"`
			Error    string `json:"error"`
		} `json:"attempts"`
	}
	_ = json.Unmarshal(mRec.Body.Bytes(), &mFail)
	if len(mFail.Attempts) != 3 {
		t.Fatalf("fetchChannelModels auto mode must record all 3 protocol attempts, got %s", mRec.Body.String())
	}
}

// TestChannelSaveValidationAndManualTestNoUsage 验证 #15、#16、#18。
func TestChannelSaveValidationAndManualTestNoUsage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"你好"}}],"usage":{"prompt_tokens":100,"completion_tokens":50}}`))
	}))
	defer srv.Close()

	a, _ := newDraftApp(t)
	// params 越界必须返回 400 invalid_params，不静默钳制。
	for _, p := range []map[string]any{
		{"temperature": -0.1, "max_tokens": 0},
		{"temperature": 2.5, "max_tokens": 0},
		{"temperature": 0, "max_tokens": -1},
		{"temperature": 0, "max_tokens": 70000},
	} {
		rec := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
			"channel": map[string]any{
				"label": "BadParams", "kind": "llm", "protocol": "openai_chat",
				"base_url": srv.URL, "api_key": "sk-1", "model": "m1", "params": p,
			},
		})
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), "invalid_params") {
			t.Fatalf("expected 400 invalid_params for %+v, got %d %s", p, rec.Code, rec.Body.String())
		}
	}

	// detected 含非法协议名 -> 400；models 含非法状态 -> 400。
	badDet := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label": "BadDet", "kind": "llm", "protocol": "auto",
			"base_url": srv.URL, "api_key": "sk-1", "model": "m1",
			"detected": map[string]string{"m1": "soap"},
		},
	})
	if badDet.Code != 400 {
		t.Fatalf("expected 400 for invalid detected protocol, got %d %s", badDet.Code, badDet.Body.String())
	}
	badStatus := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label": "BadSt", "kind": "llm", "protocol": "auto",
			"base_url": srv.URL, "api_key": "sk-1", "model": "m1",
			"models": map[string]any{"items": []map[string]any{{"id": "m1", "status": "bogus"}}},
		},
	})
	if badStatus.Code != 400 {
		t.Fatalf("expected 400 for invalid model status, got %d %s", badStatus.Code, badStatus.Body.String())
	}

	// models 重复项应去重。
	dupRec := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label": "Dup", "kind": "llm", "protocol": "openai_chat",
			"base_url": srv.URL, "api_key": "sk-1", "model": "m1",
			"models": map[string]any{"items": []map[string]any{
				{"id": "m1", "status": "ok"},
				{"id": "m1", "status": "failed"},
				{"id": "m2", "status": "untested"},
			}},
		},
	})
	var dupOut struct {
		OK      bool        `json:"ok"`
		Channel ChannelView `json:"channel"`
	}
	if err := json.Unmarshal(dupRec.Body.Bytes(), &dupOut); err != nil || !dupOut.OK {
		t.Fatalf("save dup failed: %d %s", dupRec.Code, dupRec.Body.String())
	}
	if dupOut.Channel.Models == nil || len(dupOut.Channel.Models.Items) != 2 {
		t.Fatalf("expected deduplicated models (len 2), got %+v", dupOut.Channel.Models)
	}

	// 手动测试和草稿测试不计入用量统计。
	doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{
		"kind": "llm", "protocol": "openai_chat", "base_url": srv.URL, "api_key": "sk-1", "model": "m1",
	})
	doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{
		"id": dupOut.Channel.ID,
	})
	st := a.ensureTranslationStore()
	if st != nil {
		summary, err := st.UsageSummary()
		if err != nil {
			t.Fatal(err)
		}
		if summary.TotalCloudRequests != 0 || summary.TotalPromptTokens != 0 || summary.TotalCompletionTokens != 0 {
			t.Fatalf("manual/draft test must not record usage, got %+v", summary)
		}
	}
}
