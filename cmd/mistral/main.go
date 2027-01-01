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

	"github.com/shusfun/mistral/internal/app"
)

const defaultListenAddr = app.DefaultListenAddr

type cliConfig struct {
	addr         string
	dataDir      string
	extensionDir string
	language     string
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
	addr := fs.String("addr", defaultListenAddr, "服务监听回环地址")
	dataDir := fs.String("data-dir", "", "插件数据目录（必填）")
	extensionDir := fs.String("extension-dir", "", "内置浏览器扩展同步目录")
	language := fs.String("language", "", "zh-CN / en-US")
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
	if !addrExplicit {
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
		language:     strings.TrimSpace(*language),
	}
	if cfg.dataDir == "" {
		return cliConfig{}, errors.New("data_dir_required")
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
	newApp      func(addr, dir string) (*app.App, error)
	listen      func(network, address string) (net.Listener, error)
	acquireLock func(dir string) (*app.DataDirLock, error)
}

func defaultServerDeps() serverDeps {
	return serverDeps{
		newApp:      app.New,
		listen:      net.Listen,
		acquireLock: app.AcquireDataDirLock,
	}
}

func runServer(cfg cliConfig, deps serverDeps) error {
	dataLock, lockErr := deps.acquireLock(cfg.dataDir)
	if lockErr != nil {
		slog.Error("data_dir_locked", "error", lockErr)
		return lockErr
	}
	defer dataLock.Release()

	a, err := deps.newApp(cfg.addr, cfg.dataDir)
	if err != nil {
		slog.Error("初始化 mistral 失败", "error", err)
		return err
	}
	a.AttachLock(dataLock)
	logFile := a.EnableLogging()
	defer logFile.Close()
	if cfg.extensionDir != "" {
		a.SyncBundledExtension(cfg.extensionDir)
	}
	defer a.Close()
	if cfg.language != "" {
		_ = a.SetLanguage(cfg.language)
	}

	// Listen strictly after app construction and initialization are complete so
	// TCP accepts never hang before /healthz is ready to serve.
	listener, err := deps.listen("tcp", cfg.addr)
	if err != nil {
		slog.Error("listen_failed", "error", err)
		return err
	}
	defer listener.Close()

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

	if err := a.ServeListener(listener); err != nil {
		slog.Error("mistral 已退出", "error", err)
		return err
	}
	return nil
}

func main() {
	cfg, err := parseCLI(os.Args[1:], os.Getenv, os.Stderr)
	if errors.Is(err, flag.ErrHelp) {
		os.Exit(0)
	}
	if err != nil {
		slog.Error("invalid_args", "error", err)
		os.Exit(2)
	}
	if err := runServer(cfg, defaultServerDeps()); err != nil {
		os.Exit(1)
	}
}
