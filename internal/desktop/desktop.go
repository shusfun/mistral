package desktop

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/shusfun/mistral/internal/app"
	"github.com/shusfun/mistral/internal/branding"
	"github.com/shusfun/mistral/internal/safefs"
	"github.com/shusfun/mistral/internal/update"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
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
func Run(manager *app.App, hidden bool) error {
	s := &Service{manager: manager, notifier: notifications.New(), notified: map[string]bool{}, notificationRoutes: map[string]string{}, confirmations: map[string]chan bool{}}
	s.host = application.New(application.Options{Name: "mistral", Icon: branding.Logo, Description: "Local model manager", Services: []application.Service{application.NewService(s), application.NewService(s.notifier)}, Assets: application.AssetOptions{Handler: manager.DesktopHandler()}, Mac: application.MacOptions{ApplicationShouldTerminateAfterLastWindowClosed: false}, OnShutdown: func() {
		s.stopDesktopEvents()
		s.cancelAllStreams()
		manager.NativeTrace("application.shutdown", desktopTrace())
		manager.Close()
	}})
	s.window = s.host.Window.NewWithOptions(application.WebviewWindowOptions{Title: "mistral", Width: 1121, Height: 821, MinWidth: 861, MinHeight: 621, Frameless: runtime.GOOS != "darwin", Windows: application.WindowsWindow{NonClientRegionSupport: true, WebView2CompositionHosting: true}, Mac: application.MacWindow{TitleBar: application.MacTitleBarHidden, InvisibleTitleBarHeight: 47}, URL: "/manage?desktop=1", Hidden: hidden})
	s.window.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		manager.NativeTrace("window.close_to_tray", desktopTrace())
		s.hideToTray()
		e.Cancel()
	})
	s.host.Event.OnApplicationEvent(events.Mac.ApplicationShouldHandleReopen, func(e *application.ApplicationEvent) { s.Show() })
	tray := s.host.SystemTray.New()
	tray.SetTooltip("mistral")
	if runtime.GOOS == "darwin" {
		tray.SetTemplateIcon(branding.TrayTemplate)
	} else {
		tray.SetIcon(branding.TrayDark).SetDarkModeIcon(branding.TrayLight)
	}
	triggerScreenshot := func() {
		trace := desktopTrace()
		shot, err := s.captureScreenshot(trace)
		if err != nil {
			s.deliverScreenshot(map[string]any{"error": err.Error(), "trace": trace})
			return
		}
		s.deliverScreenshot(shot)
	}
	triggerUpdateCheck := func() {
		s.ShowRoute("updates")
		go func() {
			res, e := s.CheckUpdate(context.Background())
			if e != nil {
				slog.Error("update.check", "error", e)
				s.host.Event.Emit("desktop:update-checked", map[string]any{"error": e.Error()})
				return
			}
			s.host.Event.Emit("desktop:update-checked", map[string]any{"result": res})
		}()
	}
	buildMenu := func() *application.Menu {
		menu := s.host.NewMenu()
		menu.Add(s.text("显示窗口", "Show window")).OnClick(func(*application.Context) { s.Show() })
		menu.Add(s.text("在浏览器中打开管理台", "Open manager in browser")).OnClick(func(*application.Context) { go manager.OpenBrowser() })
		menu.Add(s.text("截图翻译", "Screenshot translate")).OnClick(func(*application.Context) {
			go triggerScreenshot()
		})
		menu.Add(s.text("检查更新", "Check for updates")).OnClick(func(*application.Context) {
			triggerUpdateCheck()
		})
		menu.AddSeparator()
		menu.Add(s.text("退出", "Quit")).OnClick(func(*application.Context) { s.quit() })
		return menu
	}
	tray.OnClick(s.Show)
	s.refreshMenus = func() {
		tray.SetMenu(buildMenu())
		menu := s.host.NewMenu()
		if runtime.GOOS == "darwin" {
			menu.AddRole(application.AppMenu)
			menu.AddRole(application.EditMenu)
			menu.AddRole(application.WindowMenu)
		}
		managerMenu := menu.AddSubmenu(s.text("管理器", "Manager"))
		managerMenu.Add(s.text("显示窗口", "Show window")).OnClick(func(*application.Context) { s.Show() })
		managerMenu.Add(s.text("在浏览器中打开管理台", "Open manager in browser")).OnClick(func(*application.Context) { go manager.OpenBrowser() })
		managerMenu.Add(s.text("截图翻译", "Screenshot translate")).OnClick(func(*application.Context) { go triggerScreenshot() })
		managerMenu.Add(s.text("检查更新", "Check for updates")).OnClick(func(*application.Context) { triggerUpdateCheck() })
		managerMenu.Add(s.text("退出", "Quit")).OnClick(func(*application.Context) { s.quit() })
		s.host.Menu.Set(menu)
	}
	s.notifier.OnNotificationResponse(func(res notifications.NotificationResult) {
		s.ShowRoute(s.routeForNotification(res.Response.ID))
	})
	s.RefreshMenus()
	manager.AttachDesktop(s)
	if app.UpdateRepository != "" && app.UpdatePublicKey != "" {
		pub, e := base64.StdEncoding.DecodeString(app.UpdatePublicKey)
		if e != nil {
			return e
		}
		p, e := newProvider(manager)
		if e != nil {
			return e
		}
		if e = s.host.Updater.Init(updater.Config{CurrentVersion: strings.TrimPrefix(app.Version, "v"), Providers: []updater.Provider{p}, PublicKey: pub, Window: updater.WindowNone}); e != nil {
			return e
		}
	}
	go func() { <-manager.Closed(); s.host.Quit() }()
	startPlatformHotkeyLoop(manager.Closed(), manager.ScreenshotHotkey, triggerScreenshot)
	go func() {
		ticker := time.NewTicker(6 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-manager.Closed():
				return
			case <-ticker.C:
				if _, e := s.CheckUpdate(context.Background()); e != nil {
					slog.Debug("update.check", "error", e)
				}
			}
		}
	}()
	return s.host.Run()
}
func (s *Service) activeUpdater() updateClient {
	if s.updater != nil {
		return s.updater
	}
	if s.host != nil && s.host.Updater != nil {
		return s.host.Updater
	}
	return nil
}

func mapUpdaterError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, updater.ErrNoPendingRelease):
		return app.ErrAlreadyCurrent
	case errors.Is(err, updater.ErrDownloadInProgress), errors.Is(err, updater.ErrRestartPending):
		return errors.New("update_in_progress")
	case errors.Is(err, updater.ErrNotConfigured), errors.Is(err, updater.ErrAlreadyConfigured):
		return errors.New("updater_unavailable")
	}
	for _, code := range []string{"update_sources_failed", "update_requires_installer", "update_asset_missing", "update_asset_invalid", "manifest_replay_rejected"} {
		if strings.Contains(err.Error(), code) {
			return errors.New(code)
		}
	}
	return err
}

func (s *Service) CheckUpdate(ctx context.Context) (any, error) {
	if update.Trace(ctx) == "" {
		ctx = update.WithTrace(ctx, "", nil)
	}
	if app.UpdateRepository == "" || app.UpdatePublicKey == "" {
		return nil, errors.New("update_repository_unconfigured")
	}
	u := s.activeUpdater()
	if u == nil {
		return nil, errors.New("updater_unavailable")
	}
	r, e := u.Check(ctx)
	if e != nil {
		return nil, mapUpdaterError(e)
	}
	if r == nil {
		return map[string]any{"available": false, "current": app.Version, "notes": ""}, nil
	}
	s.mu.Lock()
	s.version = r.Version
	s.mu.Unlock()
	return map[string]any{"available": true, "current": app.Version, "notes": r.Notes, "manifest": map[string]any{"version": r.Version, "notes": r.Notes}}, nil
}

func cleanupWailsStagingDirs() {
	matches, _ := filepath.Glob(filepath.Join(os.TempDir(), "wails-update-*"))
	for _, m := range matches {
		_ = safefs.RemoveAll(m)
	}
}

func (s *Service) InstallUpdate(ctx context.Context, trace, id string) error {
	ctx = update.WithTrace(ctx, trace, func(step, source string) { s.manager.UpdatePhase(id, step, source) })
	ctx = context.WithValue(ctx, downloadProgressKey{}, downloadProgressFunc(func(done, total int64) {
		s.manager.UpdateProgress(id, done, total, "downloading")
	}))
	s.mu.Lock()
	if s.updating {
		s.mu.Unlock()
		return errors.New("update_in_progress")
	}
	s.updating = true
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.updating = false; s.mu.Unlock() }()
	s.manager.UpdateProgress(id, 0, 0, "checking")
	res, e := s.CheckUpdate(ctx)
	if e != nil {
		return e
	}
	if resMap, ok := res.(map[string]any); ok {
		if avail, ok := resMap["available"].(bool); ok && !avail {
			return app.ErrAlreadyCurrent
		}
	}
	u := s.activeUpdater()
	if u == nil {
		return errors.New("updater_unavailable")
	}
	if s.host != nil {
		offCheck := s.host.Event.On(updater.EventCheckStarted, func(*application.CustomEvent) {
			s.manager.UpdateProgress(id, 0, 0, "checking")
		})
		defer offCheck()
		offProgress := s.host.Event.On(updater.EventDownloadProgress, func(e *application.CustomEvent) {
			if p, ok := e.Data.(updater.Progress); ok && p.Written > 0 {
				s.manager.UpdateProgress(id, p.Written, p.Total, "downloading")
			}
		})
		defer offProgress()
		offVerify := s.host.Event.On(updater.EventVerifying, func(*application.CustomEvent) {
			s.manager.UpdatePhase(id, "verifying", "")
		})
		defer offVerify()
		offInstall := s.host.Event.On(updater.EventInstalling, func(*application.CustomEvent) {
			s.manager.UpdatePhase(id, "extracting", "")
		})
		defer offInstall()
		offReady := s.host.Event.On(updater.EventUpdateReady, func(*application.CustomEvent) {
			s.manager.UpdatePhase(id, "ready_to_restart", "")
		})
		defer offReady()
	}
	if e := u.DownloadAndInstall(ctx); e != nil {
		mapped := mapUpdaterError(e)
		if !errors.Is(mapped, app.ErrAlreadyCurrent) {
			cleanupWailsStagingDirs()
		}
		return mapped
	}
	s.mu.Lock()
	version := s.version
	s.mu.Unlock()
	stagedPath := u.DownloadedPath()
	_ = s.manager.MarkUpdatePendingRestart(id, version, stagedPath)
	if !s.confirm(ctx, trace, s.text("更新已准备好。立即停止模型并重启？", "The update is ready. Stop models and restart now?")) {
		// Keep staged Wails files and leave the operation in pending_restart (V2 O1/O2).
		return app.ErrPendingRestart
	}
	if e := s.RestartUpdate(ctx, trace); e != nil {
		return e
	}
	s.manager.ClearPendingRestart()
	return nil
}

var prepareGuardFn = prepareGuard

func (s *Service) RestartUpdate(ctx context.Context, trace string) error {
	s.mu.Lock()
	version := s.version
	s.mu.Unlock()
	if version == "" {
		version = s.manager.PendingRestartVersion()
	}
	u := s.activeUpdater()
	if u == nil {
		return errors.New("updater_unavailable")
	}
	visible := s.window != nil && s.window.IsVisible()
	transaction, e := prepareGuardFn(s.manager, version, trace, !visible)
	if e != nil {
		return e
	}
	if e = u.Restart(ctx); e != nil {
		cancelGuard(transaction)
		return mapUpdaterError(e)
	}
	return nil
}

func shouldNotifyOperationKind(kind string) bool {
	switch kind {
	case "update", "install", "import", "prepare", "start", "stop", "restart", "ocr_install", "fallback_cpu":
		return true
	default:
		return false
	}
}

func routeForOperation(op app.Operation) string {
	switch op.Kind {
	case "update":
		return "updates"
	case "install", "import":
		return "models"
	case "prepare", "start", "stop", "restart":
		return "instances"
	case "ocr_install":
		if op.Source == "translate" {
			return "translate"
		}
		return "updates"
	case "fallback_cpu":
		return "overview"
	default:
		return "activity"
	}
}

func (s *Service) routeForNotification(id string) string {
	s.mu.Lock()
	route := s.notificationRoutes[id]
	s.mu.Unlock()
	if route != "" {
		return route
	}
	if strings.HasPrefix(id, pairingNotificationPrefix) {
		return "connection"
	}
	return "activity"
}

func pairingNotificationID(requestID string) string {
	return pairingNotificationPrefix + requestID
}

func clientDisplayName(clientType string, en bool) string {
	if clientType == "t3_powertools" {
		return "T3 PowerTools"
	}
	if en {
		return "Browser extension"
	}
	return "浏览器扩展"
}

func formatPairingNotificationBody(clientType, code string, reauthorize, en bool) string {
	name := clientDisplayName(clientType, en)
	if reauthorize {
		if en {
			return name + " requested reauthorization (approving replaces its old token). Code " + code
		}
		return name + " 请求重新授权（批准后会替换旧 Token），核对码 " + code
	}
	if en {
		return name + " requested to connect. Code " + code
	}
	return name + " 请求接入，核对码 " + code
}

func (s *Service) activeNotifier() notificationSender {
	if s.pairingNotifier != nil {
		return s.pairingNotifier
	}
	if s.notifier != nil {
		return s.notifier
	}
	return nil
}

func (s *Service) pairingWindowState() (visible, minimised, focused bool) {
	if s.windowStateFn != nil {
		return s.windowStateFn()
	}
	if s.window == nil {
		return false, false, false
	}
	return s.window.IsVisible(), s.window.IsMinimised(), s.window.IsFocused()
}

func (s *Service) triggerShowRoute(route string) {
	if s.showRouteFn != nil {
		s.showRouteFn(route)
		return
	}
	if s.window != nil && s.host != nil {
		s.ShowRoute(route)
	}
}

func (s *Service) PairingRequested(requestID string) {
	if requestID == "" || s.manager == nil {
		return
	}
	ticket, ok := s.manager.PendingPairing(requestID)
	if !ok {
		return
	}
	notifID := pairingNotificationID(requestID)

	s.mu.Lock()
	if s.notified == nil {
		s.notified = map[string]bool{}
	}
	if s.notificationRoutes == nil {
		s.notificationRoutes = map[string]string{}
	}
	if _, found := s.notified[notifID]; found {
		s.mu.Unlock()
		return
	}
	if len(s.notificationOrder) >= 200 {
		evict := s.notificationOrder[0]
		delete(s.notified, evict)
		delete(s.notificationRoutes, evict)
		s.notificationOrder = s.notificationOrder[1:]
	}
	s.notificationOrder = append(s.notificationOrder, notifID)
	s.notificationRoutes[notifID] = "connection"
	s.notified[notifID] = true
	inConfirm := len(s.confirmations) > 0
	s.mu.Unlock()

	visible, minimised, focused := s.pairingWindowState()
	// 主人正在确认框中时不抢焦点，只发通知；窗口不可见、最小化或未聚焦时唤起并切到 connection。
	if !inConfirm && (!visible || minimised || !focused) {
		s.triggerShowRoute("connection")
	}

	n := s.activeNotifier()
	if n == nil {
		return
	}
	allowed, err := n.CheckNotificationAuthorization()
	if err != nil || !allowed {
		return
	}
	en := s.manager.Language() == "en-US"
	body := formatPairingNotificationBody(ticket.ClientType, ticket.Code, ticket.Reauthorize, en)
	if err := n.SendNotification(notifications.NotificationOptions{ID: notifID, Title: "mistral", Body: body}); err != nil {
		slog.Warn("notification.failed", "reason", "NATIVE_NOTIFICATION_UNAVAILABLE")
	} else {
		s.manager.NativeTrace("notification.pairing", "")
	}
}

func (s *Service) notifyTask(id string) (bool, error) {
	op, ok := s.manager.CompletedOperation(id)
	if !ok || !shouldNotifyOperationKind(op.Kind) {
		return false, nil
	}
	if op.Kind == "update" && op.Step == "already_current" {
		return false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if sent, found := s.notified[id]; found {
		return sent, nil
	}
	if s.notificationRoutes == nil {
		s.notificationRoutes = map[string]string{}
	}
	if len(s.notificationOrder) >= 200 {
		evict := s.notificationOrder[0]
		delete(s.notified, evict)
		delete(s.notificationRoutes, evict)
		s.notificationOrder = s.notificationOrder[1:]
	}
	s.notificationOrder = append(s.notificationOrder, id)
	s.notificationRoutes[id] = routeForOperation(op)
	if s.window != nil && s.window.IsFocused() && s.window.IsVisible() {
		s.notified[id] = false
		s.manager.NativeTrace("notification.foreground", op.TraceID)
		return false, nil
	}
	if s.notifier == nil {
		s.notified[id] = true
		return true, nil
	}
	allowed, err := s.notifier.CheckNotificationAuthorization()
	if err != nil || !allowed {
		s.notified[id] = true
		return true, nil
	}
	body := s.text("任务已完成，可返回管理器查看。", "Task completed. Open the manager to review.")
	if op.State == "failed" {
		body = s.text("任务失败，请返回管理器查看原因。", "Task failed. Open the manager for details.")
	}
	if detail := strings.TrimSpace(op.Detail); detail != "" {
		runes := []rune(detail)
		if len(runes) > 120 {
			detail = string(runes[:120]) + "…"
		}
		body = body + " " + detail
	}
	s.notified[id] = true
	err = s.notifier.SendNotification(notifications.NotificationOptions{ID: op.ID, Title: "mistral", Body: body})
	if err == nil {
		s.manager.NativeTrace("notification.native", op.TraceID)
		s.notified[id] = true
	}
	return true, err
}

func (s *Service) TaskCompleted(id string) {
	if _, err := s.notifyTask(id); err != nil {
		slog.Warn("notification.failed", "reason", "NATIVE_NOTIFICATION_UNAVAILABLE")
	}
}

func (s *Service) confirm(ctx context.Context, trace, message string) bool {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return false
	}
	id := hex.EncodeToString(nonce[:])
	answer := make(chan bool, 1)
	s.mu.Lock()
	s.confirmations[id] = answer
	s.mu.Unlock()
	defer func() { s.mu.Lock(); delete(s.confirmations, id); s.mu.Unlock() }()
	s.Show()
	s.host.Event.Emit("desktop:confirm", map[string]string{"id": id, "message": message, "trace": trace})
	select {
	case accepted := <-answer:
		return accepted
	case <-ctx.Done():
		return false
	}
}
