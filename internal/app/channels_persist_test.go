package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/safefs"
)

// TestChannelSaveWriteFailureLeavesMemoryUntouched 验证 #4：写盘失败时不改内存和熔断器。
func TestChannelSaveWriteFailureLeavesMemoryUntouched(t *testing.T) {
	a, statePath := newDraftApp(t)
	save := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label": "Orig", "kind": "llm", "protocol": "openai_chat",
			"base_url": "https://api.example.com", "api_key": "sk-orig", "model": "m1",
		},
	})
	var saved struct {
		Channel ChannelView `json:"channel"`
	}
	if err := json.Unmarshal(save.Body.Bytes(), &saved); err != nil || saved.Channel.ID == "" {
		t.Fatalf("initial save failed: %d %s", save.Code, save.Body.String())
	}
	a.ensureBreakers().recordPermanent(saved.Channel.ID, "cloud_auth_rejected")

	// 让 statePath 变成目录导致 os.Rename 失败。
	_ = safefs.Remove(statePath)
	if err := os.Mkdir(statePath, 0700); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = safefs.RemoveAll(statePath) }()

	rec := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"id": saved.Channel.ID, "label": "ShouldNotStick", "kind": "llm", "protocol": "openai_chat",
			"base_url": "https://other.example.com", "api_key": "sk-new", "model": "m2",
		},
	})
	if rec.Code != 500 || !strings.Contains(rec.Body.String(), "settings_write_failed") {
		t.Fatalf("expected 500 settings_write_failed, got %d %s", rec.Code, rec.Body.String())
	}
	a.mu.Lock()
	ch := a.config.Channels[0]
	a.mu.Unlock()
	if ch.Label != "Orig" || ch.Model != "m1" || ch.BaseURL != "https://api.example.com" {
		t.Fatalf("memory must stay unchanged after write failure, got %+v", ch)
	}
	if h := a.ensureBreakers().snapshot(saved.Channel.ID, true); h.State != "failed" {
		t.Fatalf("breaker must stay failed after write failure, got %+v", h)
	}
}

// TestChannelWriteAmplificationAndStartupNoSave 验证 #13：
// 1. 只改名称不重置熔断；
// 2. auto 测试成功一次最多写一次盘；
// 3. DeepL 测试无改动不写盘；
// 4. 启动时无迁移不重写 state.json。
func TestChannelWriteAmplificationAndStartupNoSave(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/chat/completions":
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"探测译文"}}]}`))
		case "/v2/translate":
			_, _ = w.Write([]byte(`{"translations":[{"text":"你好"}]}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	statePath := filepath.Join(dir, "state.json")

	// 只改名称不重置熔断。
	save := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label": "AutoCh", "kind": "llm", "protocol": "auto",
			"base_url": srv.URL, "api_key": "sk-1", "model": "gpt-4o-mini",
		},
	})
	var saved struct {
		Channel ChannelView `json:"channel"`
	}
	_ = json.Unmarshal(save.Body.Bytes(), &saved)
	a.ensureBreakers().recordPermanent(saved.Channel.ID, "cloud_auth_rejected")

	rename := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"id": saved.Channel.ID, "label": "AutoCh Renamed", "kind": "llm", "protocol": "auto",
			"base_url": srv.URL, "api_key": "", "model": "gpt-4o-mini",
		},
	})
	if rename.Code != 200 {
		t.Fatalf("rename failed: %d %s", rename.Code, rename.Body.String())
	}
	if h := a.ensureBreakers().snapshot(saved.Channel.ID, true); h.State != "failed" {
		t.Fatalf("renaming channel must not reset breaker, got %+v", h)
	}

	// auto 测试成功一次只写一次盘（通过检查未产生两次 .bak 替换 / state.json.bak 中应无 detected，因为只写了一次）。
	// 先保存一份干净基线，让 state.json 没有 detected，然后测试一次：若写了两次盘，state.json.bak 就会含 detected！
	tRec := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": saved.Channel.ID})
	if tRec.Code != 200 {
		t.Fatalf("auto test failed: %d %s", tRec.Code, tRec.Body.String())
	}
	if bakBytes, err := os.ReadFile(statePath + ".bak"); err == nil {
		if strings.Contains(string(bakBytes), `"detected"`) {
			t.Fatalf("auto test wrote state.json more than once (bak already contains detected):\n%s", string(bakBytes))
		}
	}

	// DeepL 测试无改动不写盘。
	dlSave := doAdminJSON(t, a, "POST", "/api/v1/channels/save", map[string]any{
		"channel": map[string]any{
			"label": "DL", "kind": "deepl", "base_url": srv.URL, "api_key": "dl-key",
		},
	})
	var dlOut struct {
		Channel ChannelView `json:"channel"`
	}
	_ = json.Unmarshal(dlSave.Body.Bytes(), &dlOut)
	beforeDL, _ := os.Stat(statePath)
	time.Sleep(25 * time.Millisecond)
	dlTest := doAdminJSON(t, a, "POST", "/api/v1/channels/test", map[string]any{"id": dlOut.Channel.ID})
	if dlTest.Code != 200 {
		t.Fatalf("deepl test failed: %d %s", dlTest.Code, dlTest.Body.String())
	}
	afterDL, _ := os.Stat(statePath)
	if !afterDL.ModTime().Equal(beforeDL.ModTime()) {
		t.Fatalf("deepl test with no config change must not rewrite state.json")
	}

	// 关闭后重新启动，无迁移不应重写 state.json。
	a.Close()
	beforeStart, _ := os.Stat(statePath)
	time.Sleep(25 * time.Millisecond)
	a2, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a2.Close()
	afterStart, _ := os.Stat(statePath)
	if !afterStart.ModTime().Equal(beforeStart.ModTime()) {
		t.Fatalf("startup without migration must not rewrite state.json (before=%v after=%v)", beforeStart.ModTime(), afterStart.ModTime())
	}
}
