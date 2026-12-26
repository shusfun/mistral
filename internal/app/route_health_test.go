package app

import (
	"testing"
	"time"
)

// TestRouteHealthMatchesContractC3 验证 C3 路由健康视图：
// local 状态映射到真实运行时状态、未装模型/运行时为 disabled、无 Key 云端渠道为 failed + cloud_key_required、
// 不在 route_order 的渠道为 disabled、routeSummaryList 与 routeHealthSnapshot 一致。
func TestRouteHealthMatchesContractC3(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	// 1. 什么都没装时 local 应为 disabled 且带安装错误码，而不是 ok。
	h := a.routeHealthSnapshot()
	if h["local"].State != "disabled" || h["local"].LastError == "" {
		t.Fatalf("uninstalled local route must be disabled with last_error, got %+v", h["local"])
	}
	summaries := a.routeSummaryList()
	if len(summaries) != 1 || summaries[0]["id"] != "local" || summaries[0]["state"] != "disabled" {
		t.Fatalf("routeSummaryList must match routeHealthSnapshot for local, got %+v", summaries)
	}

	// 2. 本地引擎冷却中 -> cooldown + until；冷却过期 -> half_open 无 until。
	future := time.Now().UTC().Add(30 * time.Second)
	a.mu.Lock()
	a.state.State = "cooldown"
	a.state.CooldownUntil = &future
	a.state.Error = "engine_exited"
	a.state.Detail = "boom"
	a.mu.Unlock()
	h = a.routeHealthSnapshot()
	if h["local"].State != "cooldown" || h["local"].Until == nil || h["local"].LastError != "engine_exited" {
		t.Fatalf("cooling local must report cooldown with until and last_error, got %+v", h["local"])
	}
	summaries = a.routeSummaryList()
	if summaries[0]["state"] != "cooldown" || summaries[0]["until"] == nil || summaries[0]["last_error"] != "engine_exited" || summaries[0]["last_error_detail"] != "boom" {
		t.Fatalf("routeSummaryList missing cooldown/error fields: %+v", summaries[0])
	}

	past := time.Now().UTC().Add(-10 * time.Second)
	a.mu.Lock()
	a.state.CooldownUntil = &past
	a.mu.Unlock()
	h = a.routeHealthSnapshot()
	if h["local"].State != "half_open" || h["local"].Until != nil {
		t.Fatalf("expired local cooldown must report half_open without until, got %+v", h["local"])
	}

	// 3. 本地启动失败 -> failed + last_error。
	a.mu.Lock()
	a.state.State = "failed"
	a.state.CooldownUntil = nil
	a.state.Error = "engine_start_failed"
	a.mu.Unlock()
	h = a.routeHealthSnapshot()
	if h["local"].State != "failed" || h["local"].LastError != "engine_start_failed" {
		t.Fatalf("failed local must report failed + last_error, got %+v", h["local"])
	}

	// 4. 云端渠道：缺 Key -> failed + cloud_key_required；不在 route_order -> disabled。
	a.mu.Lock()
	a.config.Channels = []Channel{
		{ID: "ch_nokey", Label: "NoKey", Kind: "llm", Protocol: "openai_chat", BaseURL: "https://api.example.com", Model: "m1", Enabled: true},
		{ID: "ch_hidden", Label: "Hidden", Kind: "llm", Protocol: "openai_chat", BaseURL: "https://api.example.com", APIKey: "sk-1", Model: "m1", Enabled: true},
	}
	a.config.RouteOrder = []string{"local", "ch_nokey"}
	a.mu.Unlock()

	h = a.routeHealthSnapshot()
	if h["ch_nokey"].State != "failed" || h["ch_nokey"].LastError != "cloud_key_required" {
		t.Fatalf("cloud channel without key must be failed + cloud_key_required, got %+v", h["ch_nokey"])
	}
	if h["ch_hidden"].State != "disabled" {
		t.Fatalf("channel absent from route_order must be disabled, got %+v", h["ch_hidden"])
	}
}
