package app

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os/exec"
	"runtime"
	"time"
)

var openBrowserURL = openURL

func (a *App) OpenBrowser() {
	if err := a.OpenBrowserRoute(""); err != nil {
		slog.Warn("browser.open_failed", "reason", a.sanitizeDetail(err.Error()))
	}
}

// OpenBrowserRoute opens the local manager UI in the default browser with a
// single-use exchange ticket. The ticket is never returned or logged.
func (a *App) OpenBrowserRoute(route string) error {
	// 已配对客户端也能调用：成功打开后 3 秒内不再重复弹出浏览器窗口。
	root := a.root()
	root.mu.Lock()
	recent := !root.lastBrowserOpen.IsZero() && time.Since(root.lastBrowserOpen) < 3*time.Second
	root.mu.Unlock()
	if recent {
		return nil
	}
	code := root.issueExchangeCode()
	target := "http://" + a.addr + "/manage#exchange=" + code
	if route != "" {
		target += "&route=" + url.QueryEscape(route)
	}
	if err := openBrowserURL(target); err != nil {
		return err
	}
	root.mu.Lock()
	root.lastBrowserOpen = time.Now()
	root.mu.Unlock()
	return nil
}

func openURL(target string) error {
	var c *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		c = exec.Command("rundll32", "url.dll,FileProtocolHandler", target)
	case "darwin":
		c = exec.Command("open", target)
	case "linux":
		if _, err := exec.LookPath("xdg-open"); err != nil {
			return errors.New("platform_browser_open_unavailable")
		}
		c = exec.Command("xdg-open", target)
	default:
		return errors.New("platform_unsupported")
	}
	setProcess(c)
	return c.Start()
}

func verifyAndNotifyInstance(client *http.Client, candidateAddr, expectedInstance, token string, quit bool) error {
	healthReq, err := http.NewRequest("GET", "http://"+candidateAddr+"/healthz", nil)
	if err != nil {
		return err
	}
	hResp, err := client.Do(healthReq)
	if err != nil {
		return err
	}
	var health struct {
		Service  string `json:"service"`
		Instance string `json:"instance"`
	}
	decodeErr := json.NewDecoder(io.LimitReader(hResp.Body, 4096)).Decode(&health)
	_ = hResp.Body.Close()
	// Verify instance identity BEFORE sending the Bearer token (M-S12).
	if decodeErr != nil || health.Service != "mistral" || health.Instance == "" {
		return errors.New("manager_identity_mismatch")
	}
	if expectedInstance != "" && health.Instance != expectedInstance {
		return errors.New("manager_identity_mismatch")
	}

	path := "/api/v1/manager/show"
	if quit {
		path = "/api/v1/manager/quit"
	}
	req, err := http.NewRequest("POST", "http://"+candidateAddr+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 && resp.StatusCode != 202 {
		return errors.New("manager_connection_failed")
	}
	return nil
}

// ConnectExisting verifies /healthz instance identity before sending credentials,
// and discovers non-default ports via instance.json (M-S12, M-S20, M-S28).
func ConnectExisting(addr, dir string, quit, pluginMode bool) error {
	resolvedDir, err := resolveDataDir(dir)
	if err != nil {
		return err
	}
	token, err := loadSecretsTokenForConnect(resolvedDir, pluginMode)
	if err != nil {
		return err
	}

	rec, recErr := readInstanceRecord(resolvedDir)
	expectedInstance := ""
	if recErr == nil {
		expectedInstance = rec.Instance
	}

	candidates := []string{}
	if recErr == nil && rec.Addr != "" {
		candidates = append(candidates, rec.Addr)
	}
	if addr != "" && (len(candidates) == 0 || candidates[0] != addr) {
		candidates = append(candidates, addr)
	}

	c := &http.Client{Timeout: 3 * time.Second}
	var lastErr error
	for _, cand := range candidates {
		// When falling back to user-supplied addr without matching rec.Addr, still require expectedInstance if known.
		if e := verifyAndNotifyInstance(c, cand, expectedInstance, token, quit); e == nil {
			return nil
		} else {
			lastErr = e
		}
	}
	if lastErr != nil {
		return lastErr
	}
	return errors.New("manager_connection_failed")
}

// QuitExisting requests the running instance for dir to quit and waits until its
// single-instance lock is released, returning a non-nil error on failure or timeout.
func QuitExisting(addr, dir string, pluginMode bool, timeout time.Duration) error {
	if err := ConnectExisting(addr, dir, true, pluginMode); err != nil {
		return err
	}
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	deadline := time.Now().Add(timeout)
	for {
		lock, err := AcquireDataDirLock(dir)
		if err == nil {
			lock.Release()
			return nil
		}
		if time.Now().After(deadline) {
			return errors.New("quit_timeout")
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func (a *App) SetLanguage(l string) error {
	if l != "zh-CN" && l != "en-US" {
		return errors.New("invalid_language")
	}
	a.mu.Lock()
	a.config.Language = l
	a.mu.Unlock()
	return a.save()
}
