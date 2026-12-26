package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// 拉取模型的响应和保存渠道一样包一层 channel，管理台读 res.channel。
func TestChannelsModelsResponseWrapsChannel(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			_, _ = w.Write([]byte(`{"data":[{"id":"m-a"},{"id":"m-b"}]}`))
		}
	}))
	defer srv.Close()

	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	save := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{"label": "E", "kind": "llm", "protocol": "openai_chat", "base_url": srv.URL, "api_key": "sk-envelope-test", "model": "m-a"},
	})
	var saved struct {
		Channel ChannelView `json:"channel"`
	}
	if err := json.Unmarshal(save.Body.Bytes(), &saved); err != nil || saved.Channel.ID == "" {
		t.Fatalf("save failed: %d %s", save.Code, save.Body.String())
	}

	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/models", map[string]any{"id": saved.Channel.ID})
	if rec.Code != 200 {
		t.Fatalf("models fetch failed: %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		OK      bool         `json:"ok"`
		Channel *ChannelView `json:"channel"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.Channel == nil || out.Channel.ID != saved.Channel.ID || out.Channel.Models == nil || len(out.Channel.Models.Items) != 2 {
		t.Fatalf("响应应为 {ok, channel}，实际: %s", rec.Body.String())
	}
}
