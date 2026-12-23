package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// 新增渠道时还没有 id：拉取模型和测试都直接用草稿配置请求上游，不落盘、不建渠道、不写 Key。

const draftTestKey = "sk-draft-7f3c91"

func newDraftFakeUpstream(t *testing.T, calls *atomic.Int32) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+draftTestKey {
			w.WriteHeader(401)
			// 上游把收到的 Key 回显在报错里，管理台响应里也不能出现。
			_, _ = w.Write([]byte(`{"error":"invalid key ` + strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ") + `"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"draft-a"},{"id":"draft-b"}]}`))
		case "/v1/chat/completions":
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"你好，世界。"}}]}`))
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func newDraftApp(t *testing.T) (*App, string) {
	t.Helper()
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.Close)
	// 先落一次盘，保证 state.json 存在，后面比字节。
	if err := a.save(); err != nil {
		t.Fatal(err)
	}
	return a, filepath.Join(dir, "state.json")
}

func readState(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestDraftChannelModelsFetch(t *testing.T) {
	var calls atomic.Int32
	srv := newDraftFakeUpstream(t, &calls)
	a, _ := newDraftApp(t)

	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/models", map[string]any{
		"kind": "llm", "protocol": "auto", "base_url": srv.URL + "/v1/", "api_key": draftTestKey,
	})
	if rec.Code != 200 {
		t.Fatalf("草稿拉取模型失败: %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		OK      bool           `json:"ok"`
		Models  *ChannelModels `json:"models"`
		Channel *ChannelView   `json:"channel"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if !out.OK || out.Models == nil || len(out.Models.Items) != 2 || out.Models.Items[0].ID != "draft-a" || out.Models.FetchedAt == "" {
		t.Fatalf("草稿拉取应返回 {ok, models}，实际: %s", rec.Body.String())
	}
	if out.Channel != nil {
		t.Fatalf("草稿拉取不应返回渠道: %s", rec.Body.String())
	}
	if len(a.config.Channels) != 0 {
		t.Fatalf("草稿拉取不应建渠道: %+v", a.config.Channels)
	}
}

func TestDraftChannelTest(t *testing.T) {
	var calls atomic.Int32
	srv := newDraftFakeUpstream(t, &calls)
	a, _ := newDraftApp(t)

	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{
		"kind": "llm", "protocol": "auto", "base_url": srv.URL, "api_key": draftTestKey, "model": "draft-a",
	})
	if rec.Code != 200 {
		t.Fatalf("草稿测试失败: %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		OK       bool   `json:"ok"`
		Protocol string `json:"protocol"`
		Sample   string `json:"sample"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if !out.OK || out.Protocol != "openai_chat" || out.Sample == "" {
		t.Fatalf("草稿测试应成功并报出探测到的协议，实际: %s", rec.Body.String())
	}
	if len(a.config.Channels) != 0 {
		t.Fatalf("草稿测试不应建渠道: %+v", a.config.Channels)
	}
}

func TestDraftChannelRequestsLeaveStateUntouched(t *testing.T) {
	var calls atomic.Int32
	srv := newDraftFakeUpstream(t, &calls)
	a, statePath := newDraftApp(t)
	before := readState(t, statePath)

	for _, c := range []struct {
		path string
		body map[string]any
	}{
		{"/api/v1/channels/models", map[string]any{"kind": "llm", "protocol": "auto", "base_url": srv.URL, "api_key": draftTestKey}},
		{"/api/v1/channels/test", map[string]any{"kind": "llm", "protocol": "auto", "base_url": srv.URL, "api_key": draftTestKey, "model": "draft-b"}},
		{"/api/v1/channels/test", map[string]any{"kind": "llm", "protocol": "auto", "base_url": srv.URL, "api_key": "sk-wrong", "model": "draft-b"}},
	} {
		rec := doAdminJSON(t, a, "POST", c.path, c.body)
		if rec.Code != 200 && rec.Code != 502 {
			t.Fatalf("%s: %d %s", c.path, rec.Code, rec.Body.String())
		}
	}
	if calls.Load() == 0 {
		t.Fatal("草稿请求应真的打到上游")
	}
	after := readState(t, statePath)
	if !bytes.Equal(before, after) {
		t.Fatalf("草稿请求改动了 state.json\nbefore=%s\nafter=%s", before, after)
	}
	if strings.Contains(string(after), draftTestKey) {
		t.Fatal("草稿 Key 被写进了 state.json")
	}
}

func TestDraftChannelErrorsNeverEchoKey(t *testing.T) {
	var calls atomic.Int32
	srv := newDraftFakeUpstream(t, &calls)
	a, _ := newDraftApp(t)
	const wrongKey = "sk-wrong-echoed-5522"

	cases := []struct {
		name     string
		path     string
		body     map[string]any
		wantCode int
		wantErr  string
	}{
		{"上游拒绝 Key 拉取", "/api/v1/channels/models", map[string]any{"kind": "llm", "protocol": "openai_chat", "base_url": srv.URL, "api_key": wrongKey}, 502, "cloud_auth_rejected"},
		{"上游拒绝 Key 测试", "/api/v1/channels/test", map[string]any{"kind": "llm", "protocol": "openai_chat", "base_url": srv.URL, "api_key": wrongKey, "model": "draft-a"}, 200, "cloud_auth_rejected"},
		{"非回环 http 地址", "/api/v1/channels/models", map[string]any{"kind": "llm", "protocol": "auto", "base_url": "http://example.com", "api_key": wrongKey}, 400, "invalid_endpoint"},
		{"缺 Key", "/api/v1/channels/models", map[string]any{"kind": "llm", "protocol": "auto", "base_url": srv.URL, "api_key": " "}, 400, "cloud_key_required"},
		{"测试缺模型", "/api/v1/channels/test", map[string]any{"kind": "llm", "protocol": "auto", "base_url": srv.URL, "api_key": wrongKey}, 400, "model_required"},
		{"未知协议", "/api/v1/channels/test", map[string]any{"kind": "llm", "protocol": "soap", "base_url": srv.URL, "api_key": wrongKey, "model": "x"}, 400, "invalid_protocol"},
		{"未知类型", "/api/v1/channels/test", map[string]any{"kind": "fax", "base_url": srv.URL, "api_key": wrongKey}, 400, "invalid_channel_kind"},
		{"DeepL 不能拉模型", "/api/v1/channels/models", map[string]any{"kind": "deepl", "base_url": "", "api_key": wrongKey}, 400, "models_not_supported"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := doAdminJSON(t, a, "POST", c.path, c.body)
			body := rec.Body.String()
			if rec.Code != c.wantCode || !strings.Contains(body, c.wantErr) {
				t.Fatalf("want %d %s, got %d %s", c.wantCode, c.wantErr, rec.Code, body)
			}
			if strings.Contains(body, wrongKey) {
				t.Fatalf("响应里出现了 Key: %s", body)
			}
		})
	}
}
