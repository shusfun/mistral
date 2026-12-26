package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/shusfun/mistral/internal/app"
	"github.com/shusfun/mistral/internal/branding"
	"github.com/shusfun/mistral/internal/desktop"
	"github.com/shusfun/mistral/internal/safefs"
	"github.com/shusfun/mistral/internal/update"
	"github.com/wailsapp/wails/v3/pkg/updater"
)

const defaultListenAddr = "127.0.0.1:19820"

type cliConfig struct {
	addr         string
	dataDir      string
	extensionDir string
	noOpen       bool
	tray         bool
	pluginMode   bool
	language     string
	quit         bool
}

func isPluginModeArg(args []string) bool {
	enabled := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			break
		}
		if arg == "-addr" || arg == "--addr" ||
			arg == "-data-dir" || arg == "--data-dir" ||
			arg == "-extension-dir" || arg == "--extension-dir" ||
			arg == "-language" || arg == "--language" {
			i++
			continue
		}
		if arg == "-plugin-mode" || arg == "--plugin-mode" {
			enabled = true
			continue
		}
		for _, prefix := range []string{"-plugin-mode=", "--plugin-mode="} {
			if strings.HasPrefix(arg, prefix) {
				v, err := strconv.ParseBool(strings.TrimPrefix(arg, prefix))
				enabled = err == nil && v
			}
		}
	}
	return enabled
}

func parseCLI(args []string, getenv func(string) string, stderr io.Writer) (cliConfig, error) {
	if getenv == nil {
		getenv = func(string) string { return "" }
	}
	fs := flag.NewFlagSet("mistral", flag.ContinueOnError)
	if stderr != nil {
		fs.SetOutput(stderr)
	} else {
		fs.SetOutput(io.Discard)
	}
	addr := fs.String("addr", defaultListenAddr, "管理器监听地址")
	dataDir := fs.String("data-dir", "", "数据目录")
	extensionDir := fs.String("extension-dir", "", "扩展目录（插件模式下用于同步内置浏览器扩展）")
	noOpen := fs.Bool("no-open", false, "不打开管理页面")
	tray := fs.Bool("tray", false, "启动后隐藏到系统托盘")
	pluginMode := fs.Bool("plugin-mode", false, "插件托管模式（跳过品牌迁移、托盘/GUI 与自更新）")
	language := fs.String("language", "", "zh-CN / en-US")
	quit := fs.Bool("quit", false, "Quit the running manager")
	if err := fs.Parse(args); err != nil {
		return cliConfig{}, err
	}

	addrExplicit := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "addr" {
			addrExplicit = true
		}
	})

	finalAddr := strings.TrimSpace(*addr)
	if *pluginMode && !addrExplicit {
		if portRaw := strings.TrimSpace(getenv("MISTRAL_PORT")); portRaw != "" {
			port, err := strconv.Atoi(portRaw)
			if err != nil || port < 0 || port > 65535 {
				return cliConfig{}, fmt.Errorf("invalid MISTRAL_PORT: %q", portRaw)
			}
			finalAddr = net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
		}
	}
	if err := validateLoopbackAddr(finalAddr); err != nil {
		return cliConfig{}, err
	}

	cfg := cliConfig{
		addr:         finalAddr,
		dataDir:      strings.TrimSpace(*dataDir),
		extensionDir: strings.TrimSpace(*extensionDir),
		noOpen:       *noOpen,
		tray:         *tray,
		pluginMode:   *pluginMode,
		language:     *language,
		quit:         *quit,
	}
	if cfg.pluginMode {
		if cfg.dataDir == "" {
			return cliConfig{}, errors.New("plugin_mode_requires_data_dir")
		}
		cfg.noOpen = true
	}
	return cfg, nil
}

func validateLoopbackAddr(addr string) error {
	host, portRaw, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("loopback_required: %w", err)
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return errors.New("loopback_required")
	}
	port, err := strconv.Atoi(portRaw)
	if err != nil || port < 0 || port > 65535 {
		return fmt.Errorf("invalid_port: %q", portRaw)
	}
	return nil
}

type serverDeps struct {
	newApp          func(addr, dir string) (*app.App, error)
	newPlugin       func(addr, dir string) (*app.App, error)
	listen          func(network, address string) (net.Listener, error)
	connectExisting func(addr, dir string, open bool, pluginMode bool) error
	acquireLock     func(dir string) (*app.DataDirLock, error)
}

func defaultServerDeps() serverDeps {
	return serverDeps{
		newApp:          app.New,
		newPlugin:       app.NewPlugin,
		listen:          net.Listen,
		connectExisting: app.ConnectExisting,
		acquireLock:     app.AcquireDataDirLock,
	}
}

func runServer(cfg cliConfig, deps serverDeps) error {
	// Acquire data-directory exclusive lock before touching state.json or listener (M-S10).
	dataLock, lockErr := deps.acquireLock(cfg.dataDir)
	if lockErr != nil {
		if !cfg.noOpen && deps.connectExisting(cfg.addr, cfg.dataDir, false, cfg.pluginMode) == nil {
			return nil
		}
		slog.Error("data_dir_locked", "error", lockErr)
		return lockErr
	}
	defer dataLock.Release()

	var a *app.App
	var err error
	if cfg.pluginMode {
		a, err = deps.newPlugin(cfg.addr, cfg.dataDir)
	} else {
		a, err = deps.newApp(cfg.addr, cfg.dataDir)
	}
	if err != nil {
		slog.Error("初始化 mistral 失败", "error", err)
		return err
	}
	a.AttachLock(dataLock)
	logFile := a.EnableLogging()
	defer logFile.Close()
	if cfg.pluginMode {
		if cfg.extensionDir != "" {
			a.SyncBundledExtension(cfg.extensionDir)
		}
	} else {
		a.SyncBundledExtension(cfg.extensionDir)
		if err := branding.Migrate(app.Version); err != nil {
			slog.Warn("branding.migration", "error", err)
		}
	}
	defer a.Close()
	if cfg.language != "" {
		_ = a.SetLanguage(cfg.language)
	}

	// Listen strictly after app construction and initialization are complete so
	// TCP accepts never hang before /healthz is ready to serve.
	listener, err := deps.listen("tcp", cfg.addr)
	if err != nil {
		if !cfg.noOpen && deps.connectExisting(cfg.addr, cfg.dataDir, false, cfg.pluginMode) == nil {
			return nil
		}
		slog.Error("listen_failed", "error", err)
		return err
	}
	defer listener.Close()
	// Handle both SIGINT and SIGTERM so engine child processes stop cleanly on logout/shutdown (M-S09).
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)
	go func() {
		select {
		case <-signals:
			a.Close()
		case <-a.Done():
		}
	}()
	if !cfg.noOpen {
		if err = desktop.EnsureWebView(a.Language()); err != nil {
			slog.Error("webview2.failed", "error", err)
			return err
		}
		go func() {
			if e := a.ServeListener(listener); e != nil {
				slog.Error("server.failed", "error", e)
				a.Close()
			}
		}()
		if err = desktop.Run(a, cfg.tray); err != nil {
			slog.Error("desktop.failed", "error", err)
			return err
		}
		return nil
	}
	if err := a.ServeListener(listener); err != nil {
		slog.Error("mistral 已退出", "error", err)
		return err
	}
	return nil
}

func runQuit(cfg cliConfig, quit func(addr, dir string, plugin bool, timeout time.Duration) error, stderr io.Writer) int {
	err := quit(cfg.addr, cfg.dataDir, cfg.pluginMode, 10*time.Second)
	if err == nil {
		return 0
	}
	slog.Error("quit_failed", "error", err)
	msg := err.Error()
	var (
		code   int
		reason string
		netErr *net.OpError
	)
	switch {
	case strings.Contains(msg, "quit_timeout"):
		code = 4
		reason = fmt.Sprintf("mistral -quit 失败：等待实例退出超时（%v）", err)
	case strings.Contains(msg, "manager_connection_failed") || errors.Is(err, os.ErrNotExist) || errors.As(err, &netErr):
		code = 3
		reason = fmt.Sprintf("mistral -quit 失败：没有找到正在运行的实例（%v）", err)
	default:
		code = 1
		reason = fmt.Sprintf("mistral -quit 失败：%v", err)
	}
	if stderr != nil {
		_, _ = fmt.Fprintln(stderr, reason)
	}
	return code
}

func main() {
	var hidden bool
	if !isPluginModeArg(os.Args[1:]) {
		updater.HandleHelperMode()
		if exe, err := os.Executable(); err == nil {
			_ = update.RecoverInterruptedTarget(exe)
		}
		if len(os.Args) == 3 && os.Args[1] == "--update-guard" {
			if e := desktop.RunGuard(os.Args[2]); e != nil {
				slog.Error("update.guard", "error", e)
			}
			return
		}
		var restoreErr error
		hidden, restoreErr = desktop.RestoreLaunch()
		if restoreErr != nil {
			slog.Error("update.restore", "error", restoreErr)
			os.Exit(1)
		}
	}

	cfg, err := parseCLI(os.Args[1:], os.Getenv, os.Stderr)
	if errors.Is(err, flag.ErrHelp) {
		os.Exit(0)
	}
	if err != nil {
		slog.Error("invalid_args", "error", err)
		os.Exit(2)
	}
	safefs.SetPluginMode(cfg.pluginMode)
	cfg.tray = hidden || cfg.tray
	if cfg.quit {
		os.Exit(runQuit(cfg, app.QuitExisting, os.Stderr))
	}
	if err := runServer(cfg, defaultServerDeps()); err != nil {
		os.Exit(1)
	}
}
