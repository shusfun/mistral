package desktop

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/app"
	"github.com/shusfun/mistral/internal/update"
	"github.com/wailsapp/wails/v3/pkg/updater"
)

type recordingUpdateHost struct {
	mu       sync.Mutex
	progress []updater.Progress
}

func (h *recordingUpdateHost) Emit(name string, data ...any) bool {
	if name == updater.EventDownloadProgress && len(data) > 0 {
		if p, ok := data[0].(updater.Progress); ok {
			h.mu.Lock()
			h.progress = append(h.progress, p)
			h.mu.Unlock()
		}
	}
	return true
}
func (h *recordingUpdateHost) OnEvent(string, func(any)) func() { return func() {} }
func (h *recordingUpdateHost) OpenWindow(updater.WindowOptions) updater.WindowHandle {
	panic("HTML update window must remain disabled")
}
func (h *recordingUpdateHost) Quit() {}

func TestRegressionV029UpdateProgressNotDoubled(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	var archive bytes.Buffer
	payload := bytes.Repeat([]byte("update-payload-bytes-"), 2048)
	name := updateName(runtime.GOOS, runtime.GOARCH)
	zw := zip.NewWriter(&archive)
	entry, err := zw.Create("mistral.exe")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := entry.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	total := int64(archive.Len())
	digest := sha256.Sum256(archive.Bytes())
	assetURL := "https://github.com/owner/manager/releases/download/v0.2.9/" + name
	m := update.Manifest{
		Version: "v0.2.9",
		Assets: []update.Asset{{
			OS:     runtime.GOOS,
			Arch:   runtime.GOARCH,
			Kind:   "wails-update",
			URL:    assetURL,
			SHA256: hex.EncodeToString(digest[:]),
			Size:   total,
		}},
	}
	manifest, _ := json.Marshal(m)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/manifest":
			_, _ = w.Write(manifest)
		case r.URL.Path == "/manifest.sig":
			_, _ = fmt.Fprint(w, base64.StdEncoding.EncodeToString(ed25519.Sign(priv, manifest)))
		case strings.HasSuffix(r.URL.Path, "/"+name+".sig"):
			_, _ = fmt.Fprint(w, base64.StdEncoding.EncodeToString(ed25519.Sign(priv, digest[:])))
		case strings.HasSuffix(r.URL.Path, "/"+name):
			_, _ = w.Write(archive.Bytes())
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	base, _ := url.Parse(srv.URL)
	client := srv.Client()
	client.Transport = rewriteRoundTripper{base, client.Transport}
	manager, err := app.New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Close()

	encodedKey := base64.StdEncoding.EncodeToString(pub)
	p := &provider{
		manager:    manager,
		client:     client,
		repository: "owner/manager",
		publicKey:  encodedKey,
		fetchManifest: func(ctx context.Context) (update.Manifest, error) {
			return update.FetchSignedSources(ctx, client, srv.URL+"/manifest", encodedKey, nil)
		},
	}
	host := &recordingUpdateHost{}
	u := updater.New(host)
	if err := u.Init(updater.Config{CurrentVersion: "0.2.8", Providers: []updater.Provider{p}, PublicKey: pub, Window: updater.WindowNone}); err != nil {
		t.Fatal(err)
	}
	traceCtx := update.WithTrace(context.Background(), "00-11111111111111111111111111111111-2222222222222222-01", nil)
	if _, err := u.Check(traceCtx); err != nil {
		t.Fatal(err)
	}
	if err := u.DownloadAndInstall(traceCtx); err != nil {
		t.Fatal(err)
	}

	host.mu.Lock()
	events := append([]updater.Progress(nil), host.progress...)
	host.mu.Unlock()
	if len(events) == 0 {
		t.Fatal("expected at least one EventDownloadProgress event")
	}
	for i, ev := range events {
		if ev.Total > 0 && ev.Written > ev.Total {
			t.Fatalf("progress[%d] exceeded total: written=%d total=%d (expected <= total)", i, ev.Written, ev.Total)
		}
	}
	last := events[len(events)-1]
	if last.Written != total || last.Total != total {
		t.Fatalf("final progress mismatch: got written=%d total=%d, want %d/%d", last.Written, last.Total, total, total)
	}
}

func TestRegressionV029DesktopEventBridgeLifecycle(t *testing.T) {
	manager, err := app.New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Close()

	type emitted struct {
		name string
		data any
	}
	evCh := make(chan emitted, 64)
	s := &Service{
		manager: manager,
		emitFn: func(name string, data ...any) {
			var first any
			if len(data) > 0 {
				first = data[0]
			}
			evCh <- emitted{name: name, data: first}
		},
	}

	// 1. ready mounts subscription and pushes initial status + live JSON payloads.
	if _, err := s.Command(context.Background(), "ready", "", ""); err != nil {
		t.Fatal(err)
	}
	var gotStatus, gotLive bool
	deadline := time.After(600 * time.Millisecond)
	for !(gotStatus && gotLive) {
		select {
		case ev := <-evCh:
			raw, ok := ev.data.(string)
			if !ok || !json.Valid([]byte(raw)) {
				t.Fatalf("event %s expected valid JSON string, got %#v", ev.name, ev.data)
			}
			if ev.name == "desktop:status" {
				gotStatus = true
			} else if ev.name == "desktop:live" {
				gotLive = true
			}
		case <-deadline:
			t.Fatalf("missing initial desktop events: status=%v live=%v", gotStatus, gotLive)
		}
	}

	// 2. hideToTray unsubscribes; subsequent settings change produces no desktop:status event.
	s.hideToTray()
	drain := func() {
		for {
			select {
			case <-evCh:
			default:
				return
			}
		}
	}
	drain()
	req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/settings", strings.NewReader(`{"theme":"dark"}`))
	w := httptest.NewRecorder()
	manager.DesktopHandler().ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("settings via DesktopHandler failed: %d %s", w.Code, w.Body.String())
	}
	select {
	case ev := <-evCh:
		t.Fatalf("unexpected desktop event while hidden to tray: %+v", ev)
	case <-time.After(150 * time.Millisecond):
	}

	// 3. Show() re-mounts subscription when ready and pushes fresh snapshot reflecting theme=dark.
	s.Show()
	gotDark := false
	deadline = time.After(600 * time.Millisecond)
	for !gotDark {
		select {
		case ev := <-evCh:
			if ev.name == "desktop:status" {
				if raw, ok := ev.data.(string); ok && strings.Contains(raw, `"theme":"dark"`) {
					gotDark = true
				}
			}
		case <-deadline:
			t.Fatal("expected Show() to remount desktop events and emit fresh status with theme=dark")
		}
	}

	s.stopDesktopEvents()
	s.cancelAllStreams()
	s.mu.Lock()
	leftStreams := len(s.streams)
	s.mu.Unlock()
	if leftStreams != 0 {
		t.Fatalf("expected 0 active streams after shutdown cleanup, got %d", leftStreams)
	}
}

func TestRegressionV029DesktopTranslateStreamCommands(t *testing.T) {
	release := make(chan struct{})
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/models") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"desk-m","object":"model"}]}`))
			return
		}
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":      "chatcmpl-desk",
			"object":  "chat.completion",
			"model":   "desk-m",
			"choices": []map[string]any{{"index": 0, "message": map[string]any{"role": "assistant", "content": "桌面流式译文"}, "finish_reason": "stop"}},
		})
	}))
	defer fake.Close()

	manager, err := app.New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Close()

	// Configure fake cloud channel via DesktopHandler.
	saveReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/channels/save", strings.NewReader(fmt.Sprintf(`{"channel":{"label":"Desk","kind":"llm","protocol":"openai_chat","base_url":%q,"api_key":"sk-desk","model":"desk-m","enabled":true}}`, fake.URL+"/v1")))
	sw := httptest.NewRecorder()
	manager.DesktopHandler().ServeHTTP(sw, saveReq)
	if sw.Code != 200 {
		t.Fatalf("save channel failed: %d %s", sw.Code, sw.Body.String())
	}
	var saved struct {
		Channel struct {
			ID string `json:"id"`
		} `json:"channel"`
	}
	_ = json.Unmarshal(sw.Body.Bytes(), &saved)
	orderReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/channels/order", strings.NewReader(fmt.Sprintf(`{"route_order":[%q]}`, saved.Channel.ID)))
	ow := httptest.NewRecorder()
	manager.DesktopHandler().ServeHTTP(ow, orderReq)
	if ow.Code != 200 {
		t.Fatalf("set route_order failed: %d %s", ow.Code, ow.Body.String())
	}

	type streamMsg struct {
		streamID string
		line     string
	}
	msgCh := make(chan streamMsg, 32)
	s := &Service{
		manager: manager,
		emitFn: func(name string, data ...any) {
			if name == "desktop:translate-stream" && len(data) > 0 {
				if m, ok := data[0].(map[string]any); ok {
					msgCh <- streamMsg{
						streamID: fmt.Sprint(m["stream_id"]),
						line:     fmt.Sprint(m["line"]),
					}
				}
			}
		},
	}
	defer s.cancelAllStreams()

	// 1. Normal stream start -> receives segment + done and cleans up map.
	startPayload := `{"stream_id":"ds-1","body":{"segments":[{"index":0,"source":"Hello desktop stream.","priority":0}],"source_lang":"en","target_lang":"zh-CN","domain":"general"}}`
	if _, err := s.Command(context.Background(), "translate-stream-start", startPayload, ""); err != nil {
		t.Fatal(err)
	}
	close(release)

	var sawSeg, sawDone bool
	deadline := time.After(2 * time.Second)
	for !(sawSeg && sawDone) {
		select {
		case msg := <-msgCh:
			if msg.streamID != "ds-1" {
				t.Fatalf("unexpected stream_id: %s", msg.streamID)
			}
			var ev map[string]any
			if err := json.Unmarshal([]byte(msg.line), &ev); err != nil {
				t.Fatalf("invalid line JSON: %q", msg.line)
			}
			if ev["type"] == "segment" && ev["translation"] == "桌面流式译文" {
				sawSeg = true
			}
			if ev["type"] == "done" {
				sawDone = true
			}
		case <-deadline:
			t.Fatalf("timed out waiting for desktop translate stream events (seg=%v done=%v)", sawSeg, sawDone)
		}
	}

	waitUntil := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(waitUntil) {
		s.mu.Lock()
		n := len(s.streams)
		s.mu.Unlock()
		if n == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	s.mu.Lock()
	if len(s.streams) != 0 {
		s.mu.Unlock()
		t.Fatalf("expected s.streams empty after completion, got %d", len(s.streams))
	}
	s.mu.Unlock()

	// 2. Invalid JSON body returns error event on desktop:translate-stream.
	badPayload := `{"stream_id":"ds-bad","body":{"segments":[]}}`
	if _, err := s.Command(context.Background(), "translate-stream-start", badPayload, ""); err != nil {
		t.Fatal(err)
	}
	select {
	case msg := <-msgCh:
		if msg.streamID != "ds-bad" || !strings.Contains(msg.line, `"type":"error"`) {
			t.Fatalf("expected error event for ds-bad, got %+v", msg)
		}
	case <-time.After(600 * time.Millisecond):
		t.Fatal("timed out waiting for error event on ds-bad")
	}

	// 3. Cancel active stream cleans up map.
	cancelPayload := `{"stream_id":"ds-cancel","body":{"segments":[{"index":0,"source":"Another desktop stream sentence to cancel.","priority":0}],"source_lang":"en","target_lang":"zh-CN","domain":"general"}}`
	if _, err := s.Command(context.Background(), "translate-stream-start", cancelPayload, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Command(context.Background(), "translate-stream-cancel", "ds-cancel", ""); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	if _, exists := s.streams["ds-cancel"]; exists {
		s.mu.Unlock()
		t.Fatal("expected ds-cancel removed from s.streams immediately on cancel")
	}
	s.mu.Unlock()
}
