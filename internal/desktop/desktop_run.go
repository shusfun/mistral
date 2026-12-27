package desktop

import (
	"context"
	"encoding/base64"
	"log/slog"
	"runtime"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/app"
	"github.com/shusfun/mistral/internal/branding"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
	"github.com/wailsapp/wails/v3/pkg/updater"
)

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
