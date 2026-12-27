package desktop

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/shusfun/mistral/internal/app"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
	"github.com/wailsapp/wails/v3/pkg/updater"
)

type updateClient interface {
	Check(context.Context) (*updater.Release, error)
	DownloadAndInstall(context.Context) error
	DownloadedPath() string
	Restart(context.Context) error
}

type notificationSender interface {
	CheckNotificationAuthorization() (bool, error)
	SendNotification(notifications.NotificationOptions) error
}

const pairingNotificationPrefix = "pairing:"

type desktopStream struct {
	cancel context.CancelFunc
}

type Service struct {
	manager            *app.App
	host               *application.App
	updater            updateClient
	window             *application.WebviewWindow
	mu                 sync.Mutex
	eventsMu           sync.Mutex
	unsubEvents        func()
	emitFn             func(name string, data ...any)
	streams            map[string]*desktopStream
	streamsWG          sync.WaitGroup
	ready              bool
	updating           bool
	version            string
	refreshMenus       func()
	notifier           *notifications.NotificationService
	pairingNotifier    notificationSender
	showRouteFn        func(string)
	windowStateFn      func() (visible, minimised, focused bool)
	notified           map[string]bool
	notificationRoutes map[string]string
	notificationOrder  []string
	confirmations      map[string]chan bool
	pendingScreenshot  map[string]any
	pendingRoute       string
	captureMu          sync.Mutex
	imagePreview       imagePreviewState
}

func normalizeDesktopRoute(route string) string {
	r := strings.TrimSpace(route)
	r = strings.TrimPrefix(r, "#")
	if r == "settings" {
		return "updates"
	}
	return r
}

func (s *Service) shutdownResources() {
	s.stopDesktopEvents()
	s.cancelAllStreams()
	if s.manager != nil {
		s.manager.Close()
	}
}

func (s *Service) quit() {
	s.shutdownResources()
	if s.host != nil {
		s.host.Quit()
	}
}

func (s *Service) emitEvent(name string, data ...any) {
	if s.emitFn != nil {
		s.emitFn(name, data...)
		return
	}
	if s.host != nil {
		s.host.Event.Emit(name, data...)
	}
}

func (s *Service) startDesktopEvents() {
	s.eventsMu.Lock()
	defer s.eventsMu.Unlock()
	if s.unsubEvents != nil || s.manager == nil || !s.Ready() {
		return
	}
	s.unsubEvents = s.manager.SubscribeDesktopEvents(func(event string, payload []byte) {
		s.emitEvent("desktop:"+event, string(payload))
	})
}

func (s *Service) stopDesktopEvents() {
	s.eventsMu.Lock()
	defer s.eventsMu.Unlock()
	unsub := s.unsubEvents
	s.unsubEvents = nil
	if unsub != nil {
		unsub()
	}
}

func (s *Service) hideToTray() {
	s.stopDesktopEvents()
	if s.window != nil {
		s.window.Hide()
	}
}

func (s *Service) cancelAllStreams() {
	s.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(s.streams))
	for id, st := range s.streams {
		if st != nil && st.cancel != nil {
			cancels = append(cancels, st.cancel)
		}
		delete(s.streams, id)
	}
	s.mu.Unlock()
	for _, c := range cancels {
		c()
	}
	s.streamsWG.Wait()
}

func (s *Service) RefreshMenus() {
	if s.refreshMenus != nil {
		s.refreshMenus()
	}
}

func (s *Service) text(zh, en string) string {
	if s.manager.Language() == "en-US" {
		return en
	}
	return zh
}
func (s *Service) Show() {
	ready := s.Ready()
	if s.window != nil {
		s.window.Show()
		if s.window.IsMinimised() {
			s.window.Restore()
		}
		if ready {
			s.window.Focus()
		}
	}
	if ready {
		s.startDesktopEvents()
	}
}

// ShowRoute 唤起窗口并让管理台切到指定页面；route 会规范化别名，未就绪时暂存待前端 ready 后下发。
func (s *Service) ShowRoute(route string) {
	norm := normalizeDesktopRoute(route)
	s.Show()
	if norm == "" {
		return
	}
	s.mu.Lock()
	ready := s.ready
	if !ready {
		s.pendingRoute = norm
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	s.emitEvent("desktop:navigate", map[string]string{"route": norm})
}
func (s *Service) Ready() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.ready }

func desktopTrace() string {
	var ids [24]byte
	if _, err := rand.Read(ids[:]); err != nil {
		return ""
	}
	return "00-" + hex.EncodeToString(ids[:16]) + "-" + hex.EncodeToString(ids[16:]) + "-01"
}

func (s *Service) captureScreenshot(trace string) (map[string]any, error) {
	if !s.captureMu.TryLock() {
		return nil, errors.New("screenshot_in_progress")
	}
	defer s.captureMu.Unlock()
	if s.window != nil {
		s.window.Hide()
		s.manager.NativeTrace("screenshot.window.hidden", trace)
		defer func() {
			s.Show()
			s.manager.NativeTrace("screenshot.window.restored", trace)
		}()
		time.Sleep(150 * time.Millisecond)
	}
	dataURL, width, height, err := captureVirtualScreenPNG()
	if err != nil {
		s.manager.NativeTrace("screenshot.capture.failed", trace)
		return nil, err
	}
	s.manager.NativeTrace("screenshot.capture.success", trace)
	return map[string]any{
		"image_base64": dataURL,
		"width":        width,
		"height":       height,
		"captured_at":  time.Now().UTC().Format(time.RFC3339),
		"trace":        trace,
	}, nil
}

func (s *Service) deliverScreenshot(shot map[string]any) {
	s.mu.Lock()
	if !s.ready {
		s.pendingScreenshot = shot
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	s.host.Event.Emit("desktop:screenshot-captured", shot)
}

func (s *Service) Command(ctx context.Context, kind, value, trace string) (any, error) {
	s.manager.NativeTrace(kind, trace)
	switch kind {
	case "ready":
		s.mu.Lock()
		s.ready = true
		shot := s.pendingScreenshot
		s.pendingScreenshot = nil
		pendingRoute := s.pendingRoute
		s.pendingRoute = ""
		s.mu.Unlock()
		s.startDesktopEvents()
		if pendingRoute != "" {
			s.emitEvent("desktop:navigate", map[string]string{"route": pendingRoute})
		}
		return shot, nil
	case "translate-stream-start":
		var req struct {
			StreamID string          `json:"stream_id"`
			Body     json.RawMessage `json:"body"`
		}
		if err := json.Unmarshal([]byte(value), &req); err != nil {
			return nil, errors.New("invalid_json")
		}
		streamID := strings.TrimSpace(req.StreamID)
		if streamID == "" {
			return nil, errors.New("invalid_stream_id")
		}
		if strings.TrimSpace(string(req.Body)) == "" {
			return nil, errors.New("invalid_json")
		}
		streamCtx, cancel := context.WithCancel(context.Background())
		handle := &desktopStream{cancel: cancel}
		s.mu.Lock()
		if s.streams == nil {
			s.streams = map[string]*desktopStream{}
		}
		if _, exists := s.streams[streamID]; exists {
			s.mu.Unlock()
			cancel()
			return nil, errors.New("stream_id_conflict")
		}
		s.streams[streamID] = handle
		s.streamsWG.Add(1)
		s.mu.Unlock()
		bodyCopy := append([]byte(nil), req.Body...)
		go func() {
			defer s.streamsWG.Done()
			defer func() {
				cancel()
				s.mu.Lock()
				if s.streams[streamID] == handle {
					delete(s.streams, streamID)
				}
				s.mu.Unlock()
			}()
			err := s.manager.RunTranslateStreamDirect(streamCtx, bodyCopy, trace, func(line []byte) {
				s.emitEvent("desktop:translate-stream", map[string]any{
					"stream_id": streamID,
					"line":      string(line),
				})
			})
			if err != nil {
				errLine, _ := json.Marshal(map[string]any{"type": "error", "error": err.Error()})
				s.emitEvent("desktop:translate-stream", map[string]any{
					"stream_id": streamID,
					"line":      string(errLine),
				})
			}
		}()
		return map[string]any{"ok": true, "stream_id": streamID}, nil
	case "translate-stream-cancel":
		streamID := strings.TrimSpace(value)
		if streamID == "" {
			return nil, errors.New("invalid_stream_id")
		}
		s.mu.Lock()
		handle := s.streams[streamID]
		delete(s.streams, streamID)
		s.mu.Unlock()
		if handle != nil && handle.cancel != nil {
			handle.cancel()
		}
		return map[string]any{"ok": handle != nil}, nil
	case "confirm-result":
		var reply struct {
			ID       string `json:"id"`
			Accepted bool   `json:"accepted"`
		}
		if json.Unmarshal([]byte(value), &reply) != nil {
			return nil, errors.New("invalid_confirmation")
		}
		s.mu.Lock()
		pending := s.confirmations[reply.ID]
		s.mu.Unlock()
		if pending != nil {
			select {
			case pending <- reply.Accepted:
			default:
			}
		}
		return nil, nil
	case "task-notification":
		return s.notifyTask(value)
	case "export":
		path, e := s.host.Dialog.SaveFile().SetFilename("mistral-diagnostics.json").AddFilter("JSON", "*.json").AttachToWindow(s.window).PromptForSingleSelection()
		if e != nil || path == "" {
			return nil, e
		}
		req := httptest.NewRequest("GET", "http://"+s.manager.Address()+"/api/v1/diagnostics", nil)
		req.Header.Set("traceparent", trace)
		w := httptest.NewRecorder()
		s.manager.DesktopHandler().ServeHTTP(w, req)
		if w.Code != 200 {
			return nil, errors.New("diagnostics_failed")
		}
		return nil, os.WriteFile(path, w.Body.Bytes(), 0600)
	case "open-ui":
		u := "http://" + s.manager.Address() + "/ui"
		if value != "" {
			u += "?instance=" + value
		}
		s.manager.OpenOfficialUI(u)
		return nil, nil
	case "import-gguf", "import-directory":
		dialog := s.host.Dialog.OpenFile().AttachToWindow(s.window)
		if kind == "import-directory" {
			dialog.CanChooseDirectories(true).CanChooseFiles(false)
		} else {
			dialog.CanChooseFiles(true).AddFilter("GGUF", "*.gguf")
		}
		path, e := dialog.PromptForSingleSelection()
		if e != nil || path == "" {
			return nil, e
		}
		return s.manager.ImportModel(path, trace)
	case "import-pack":
		dialog := s.host.Dialog.OpenFile().AttachToWindow(s.window).CanChooseFiles(true).AddFilter("Qingyi Pack", "*.jsonl;*.gz")
		path, e := dialog.PromptForSingleSelection()
		if e != nil || path == "" {
			return nil, e
		}
		return s.manager.ImportPackFile(path, trace)
	case "open-extension-dir":
		return nil, app.OpenFolderInFileManager(s.manager.ExtensionDirectory())
	case "update":
		var req struct {
			Force bool `json:"force"`
		}
		if strings.TrimSpace(value) != "" {
			if err := json.Unmarshal([]byte(value), &req); err != nil {
				return nil, errors.New("invalid_json")
			}
		}
		return s.manager.StartDesktopUpdate(trace, req.Force)
	case "capture-screen":
		return s.captureScreenshot(trace)
	case "open-image-preview":
		return nil, s.openImagePreview(ctx, value, trace)
	case "read-image-preview":
		return s.readImagePreview(ctx)
	case "quit":
		s.quit()
		return nil, nil
	default:
		return nil, errors.New("desktop_command_unknown")
	}
}
