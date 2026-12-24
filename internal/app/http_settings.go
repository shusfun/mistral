package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func (a *App) status(w http.ResponseWriter, r *http.Request) {
	if a.parent != nil {
		installed := a.parent.installedSnapshot()
		a.mu.Lock()
		a.installed = installed
		a.mu.Unlock()
	}
	if id := r.URL.Query().Get("model"); id != "" && a.parent == nil {
		child, e := a.resolveDeployment(id)
		if e != nil {
			fail(w, 404, e.Error())
			return
		}
		if child != a {
			child.status(w, r)
			return
		}
	}
	a.mu.Lock()
	c := a.config
	hasCloudKey := c.CloudAPIKey != ""
	hasDeepLKey := c.DeepLKey != ""
	c.Token = ""
	c.CloudAPIKey = ""
	c.DeepLKey = ""
	c.ExtensionTokens = nil
	s := a.state
	recovered := a.recoveredFromBackup
	evicted := append([]string(nil), a.evictedDeployments...)
	a.mu.Unlock()
	if s.CooldownUntil != nil && !time.Now().UTC().Before(*s.CooldownUntil) && s.State == "cooldown" {
		s.State = "failed"
		s.CooldownUntil = nil
	}
	ops := a.operationSnapshot()
	revision := ""
	selectedBackend := c.Backend
	for _, in := range a.installedSnapshot() {
		if in.Kind == "engine" && in.Path == c.Engine && c.Backend == "auto" {
			selectedBackend = in.Backend
		}
		if in.Kind == "model" && in.ID == c.Model && (c.ModelVersion == "" || c.ModelVersion == in.Version) {
			revision = in.Version + ":" + in.SHA256
			if c.ModelVersion == "" {
				c.ModelVersion = in.Version
			}
		}
	}
	var updateResult map[string]any
	if b, e := os.ReadFile(filepath.Join(a.dataDir, "update-status.json")); e == nil {
		_ = json.Unmarshal(b, &updateResult)
	}
	views := a.deploymentViews()
	fingerprint := ""
	for _, v := range views {
		if v.Model == c.Model {
			fingerprint = v.Fingerprint
			break
		}
	}
	var storeStat any
	if st := a.root().ensureTranslationStore(); st != nil {
		storeStat = st.Status()
	}
	pluginMode := a.root().isPluginMode()
	endpoint := "http://" + a.addr
	if pluginMode && r != nil && r.Host != "" {
		if _, port, splitErr := net.SplitHostPort(r.Host); splitErr == nil && port != "" {
			// Behind WakeProxy, r.Host carries the public listener address while a.addr is an ephemeral backend port.
			endpoint = "http://" + r.Host
		}
	}
	a.root().mu.Lock()
	reauthReq := a.root().reauthRequired
	reauthReason := a.root().reauthReason
	a.root().mu.Unlock()
	backendDec := a.getBackendDecision()
	if backendDec != nil && backendDec.Backend != "" && c.Backend == "auto" {
		selectedBackend = backendDec.Backend
	}
	writeJSON(w, 200, map[string]any{
		"status":                s,
		"settings":              c,
		"has_cloud_key":         hasCloudKey,
		"has_deepl_key":         hasDeepLKey,
		"reauth_required":       reauthReq,
		"reauth_reason":         reauthReason,
		"recovered_from_backup": recovered,
		"evicted_deployments":   evicted,
		"temp_storage":          scanTempStorage(a.dataDir),
		"translation_store":     storeStat,
		"extension":             a.root().extensionStatusSnapshot(),
		"extension_version":     a.root().ExtensionBundleVersion(),
		"ocr":                   a.root().ensureOCRSupervisor().Status(),
		"operations":            ops,
		"platform":              runtime.GOOS + "/" + runtime.GOARCH,
		"version":               Version,
		"model_revision":        revision,
		"deployment_revision":   fingerprint,
		"deployments":           views,
		"endpoint":              endpoint,
		"selected_backend":      selectedBackend,
		"backend_decision":      backendDec,
		"update_result":         updateResult,
		"plugin_mode":           pluginMode,
	})
}

func (a *App) settings(w http.ResponseWriter, r *http.Request) {
	var v struct {
		Theme                 *string   `json:"theme"`
		Language              *string   `json:"language"`
		Backend               *string   `json:"backend"`
		Model                 *string   `json:"model"`
		ModelVersion          *string   `json:"model_version"`
		AutoStart             *bool     `json:"auto_start"`
		IdleMinutes           *int      `json:"idle_minutes"`
		Mirrors               *[]string `json:"mirrors"`
		AllowedExtensions     *[]string `json:"allowed_extensions"`
		MaxRunningDeployments *int      `json:"max_running_deployments"`
		CloudAPIURL           *string   `json:"cloud_api_url"`
		CloudAPIKey           *string   `json:"cloud_api_key"`
		ClearCloudKey         *bool     `json:"clear_cloud_key"`
		CloudModel            *string   `json:"cloud_model"`
		CloudServiceType      *string   `json:"cloud_service_type"`
		DeepLURL              *string   `json:"deepl_url"`
		DeepLKey              *string   `json:"deepl_key"`
		ClearDeepLKey         *bool     `json:"clear_deepl_key"`
		DailyRequestLimit     *int64    `json:"daily_request_limit"`
		DailyTokenLimit       *int64    `json:"daily_token_limit"`
		DefaultTargetLang     *string   `json:"default_target_lang"`
		CacheBudgetBytes      *int64    `json:"cache_budget_bytes"`
		TranslateRouting      *string   `json:"translate_routing"`
		ScreenshotHotkey      *string   `json:"screenshot_hotkey"`
		LaunchAtLogin         *bool     `json:"launch_at_login"`
		CloudImageConfirmed   *bool     `json:"cloud_image_confirmed"`
	}
	if err := decode(w, r, &v); err != nil {
		fail(w, 400, "invalid_json")
		return
	}
	if v.Theme != nil && *v.Theme != "system" && *v.Theme != "light" && *v.Theme != "dark" {
		fail(w, 400, "invalid_theme")
		return
	}
	if v.Language != nil && *v.Language != "zh-CN" && *v.Language != "en-US" {
		fail(w, 400, "invalid_language")
		return
	}
	if v.Backend != nil && *v.Backend != "cpu" && *v.Backend != "auto" && *v.Backend != "cuda" && *v.Backend != "metal" {
		fail(w, 400, "invalid_backend")
		return
	}
	if v.IdleMinutes != nil && (*v.IdleMinutes < 0 || *v.IdleMinutes > 1440) {
		fail(w, 400, "invalid_idle_minutes")
		return
	}
	if v.MaxRunningDeployments != nil && (*v.MaxRunningDeployments < 0 || *v.MaxRunningDeployments > 32) {
		fail(w, 400, "invalid_tuning")
		return
	}
	if v.TranslateRouting != nil && *v.TranslateRouting != "local-first" && *v.TranslateRouting != "local-only" && *v.TranslateRouting != "cloud-only" {
		fail(w, 400, "invalid_routing")
		return
	}
	if v.CloudAPIURL != nil && strings.TrimSpace(*v.CloudAPIURL) != "" {
		u, e := url.Parse(strings.TrimSpace(*v.CloudAPIURL))
		if e != nil || (u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost"))) || u.Host == "" || u.User != nil {
			fail(w, 400, "invalid_endpoint")
			return
		}
	}
	if v.CloudServiceType != nil && *v.CloudServiceType != "chat" && *v.CloudServiceType != "deepl" {
		fail(w, 400, "invalid_service_type")
		return
	}
	if v.DeepLURL != nil && strings.TrimSpace(*v.DeepLURL) != "" {
		if _, e := ResolveDeepLEndpoint(*v.DeepLURL, ""); e != nil {
			fail(w, 400, "invalid_endpoint")
			return
		}
	}
	if v.DailyRequestLimit != nil && (*v.DailyRequestLimit < 0 || *v.DailyRequestLimit > 100_000_000) {
		fail(w, 400, "invalid_quota_limit")
		return
	}
	if v.DailyTokenLimit != nil && (*v.DailyTokenLimit < 0 || *v.DailyTokenLimit > 100_000_000_000) {
		fail(w, 400, "invalid_quota_limit")
		return
	}
	if v.CacheBudgetBytes != nil && (*v.CacheBudgetBytes < 32<<20 || *v.CacheBudgetBytes > 16<<30) {
		fail(w, 400, "invalid_cache_budget")
		return
	}
	if v.LaunchAtLogin != nil && a.root().isPluginMode() {
		fail(w, http.StatusConflict, "plugin_managed_lifecycle")
		return
	}
	if v.Mirrors != nil {
		for _, m := range *v.Mirrors {
			u, e := url.Parse(m)
			if e != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
				fail(w, 400, "invalid_mirror")
				return
			}
		}
	}
	a.lifecycle.Lock()
	defer a.lifecycle.Unlock()
	a.mu.Lock()
	if a.engine != nil && (v.Backend != nil && *v.Backend != a.config.Backend || v.Model != nil && *v.Model != a.config.Model || v.ModelVersion != nil && *v.ModelVersion != a.config.ModelVersion) {
		a.mu.Unlock()
		fail(w, 409, "stop_before_switch")
		return
	}
	resetCD := false
	if v.Model != nil {
		version := ""
		if v.ModelVersion != nil {
			version = *v.ModelVersion
		}
		selected, ok := a.modelLocked(*v.Model, version)
		if !ok {
			a.mu.Unlock()
			fail(w, 400, "model_not_installed")
			return
		}
		a.selectModelLocked(selected)
		resetCD = true
	}
	if v.Theme != nil {
		a.config.Theme = *v.Theme
	}
	if v.Language != nil {
		a.config.Language = *v.Language
	}
	if v.Backend != nil {
		a.config.Backend = *v.Backend
		a.state.DegradedCPU = false
		resetCD = true
	}
	if v.AutoStart != nil {
		a.config.AutoStart = *v.AutoStart
	}
	if v.IdleMinutes != nil {
		a.config.IdleMinutes = *v.IdleMinutes
	}
	if v.Mirrors != nil {
		a.config.Mirrors = *v.Mirrors
	}
	if v.AllowedExtensions != nil {
		a.config.AllowedExtensions = *v.AllowedExtensions
	}
	if v.MaxRunningDeployments != nil {
		a.config.MaxRunningDeployments = *v.MaxRunningDeployments
	}
	if v.CloudAPIURL != nil {
		a.config.CloudAPIURL = strings.TrimSpace(*v.CloudAPIURL)
	}
	if v.ClearCloudKey != nil && *v.ClearCloudKey {
		a.config.CloudAPIKey = ""
	} else if v.CloudAPIKey != nil && strings.TrimSpace(*v.CloudAPIKey) != "" {
		a.config.CloudAPIKey = strings.TrimSpace(*v.CloudAPIKey)
	}
	if v.CloudModel != nil {
		a.config.CloudModel = strings.TrimSpace(*v.CloudModel)
	}
	if v.CloudServiceType != nil {
		a.config.CloudServiceType = *v.CloudServiceType
	}
	if v.DeepLURL != nil {
		a.config.DeepLURL = strings.TrimSpace(*v.DeepLURL)
	}
	if v.ClearDeepLKey != nil && *v.ClearDeepLKey {
		a.config.DeepLKey = ""
	} else if v.DeepLKey != nil && strings.TrimSpace(*v.DeepLKey) != "" {
		a.config.DeepLKey = strings.TrimSpace(*v.DeepLKey)
	}
	if v.DailyRequestLimit != nil {
		a.config.DailyRequestLimit = *v.DailyRequestLimit
	}
	if v.DailyTokenLimit != nil {
		a.config.DailyTokenLimit = *v.DailyTokenLimit
	}
	if v.DefaultTargetLang != nil && strings.TrimSpace(*v.DefaultTargetLang) != "" {
		a.config.DefaultTargetLang = NormalizeRuleLang(*v.DefaultTargetLang)
	}
	var updatedBudget int64
	if v.CacheBudgetBytes != nil {
		a.config.CacheBudgetBytes = *v.CacheBudgetBytes
		updatedBudget = *v.CacheBudgetBytes
	}
	if v.TranslateRouting != nil {
		a.config.TranslateRouting = *v.TranslateRouting
	}
	if v.ScreenshotHotkey != nil {
		a.config.ScreenshotHotkey = strings.TrimSpace(*v.ScreenshotHotkey)
	}
	if v.LaunchAtLogin != nil {
		if err := setLaunchAtLogin(*v.LaunchAtLogin); err != nil {
			a.mu.Unlock()
			fail(w, 500, err.Error())
			return
		}
		a.config.LaunchAtLogin = *v.LaunchAtLogin
	}
	if v.CloudImageConfirmed != nil {
		a.config.CloudImageConfirmed = *v.CloudImageConfirmed
	}
	a.mu.Unlock()
	if resetCD {
		a.resetCooldown()
	}
	if updatedBudget > 0 {
		if st := a.root().ensureTranslationStore(); st != nil {
			st.SetBudgetBytes(updatedBudget)
		}
	}
	if err := a.save(); err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	if v.Language != nil {
		a.mu.Lock()
		desktop := a.desktop
		a.mu.Unlock()
		if desktop != nil {
			desktop.RefreshMenus()
		}
	}
	a.status(w, r)
}

func (a *App) events(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	f, ok := w.(http.Flusher)
	if !ok {
		return
	}
	root := a.root()
	root.activeSSE.Add(1)
	defer root.activeSSE.Add(-1)
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		b, _ := json.Marshal(map[string]any{"status": a.stateSnapshot(), "operations": a.operationSnapshot(), "deployments": a.deploymentViews(), "extension_version": a.root().ExtensionBundleVersion(), "extension": a.root().extensionStatusSnapshot()})
		if _, err := fmt.Fprintf(w, "event: status\ndata: %s\n\n", b); err != nil {
			return
		}
		f.Flush()
		select {
		case <-r.Context().Done():
			return
		case <-a.closed:
			return
		case <-tick.C:
		}
	}
}

func (a *App) managerLogs(w http.ResponseWriter, _ *http.Request) {
	a.mu.Lock()
	tok := a.config.Token
	ck := a.config.CloudAPIKey
	a.mu.Unlock()
	logs := ""
	if f, e := os.Open(filepath.Join(a.dataDir, "manager.log")); e == nil {
		defer f.Close()
		info, _ := f.Stat()
		if info != nil && info.Size() > 64<<10 {
			_, _ = f.Seek(-(64 << 10), io.SeekEnd)
		}
		b, _ := io.ReadAll(io.LimitReader(f, 64<<10))
		logs = string(b)
		if tok != "" {
			logs = strings.ReplaceAll(logs, tok, "[redacted]")
		}
		if ck != "" {
			logs = strings.ReplaceAll(logs, ck, "[redacted]")
		}
	}
	writeJSON(w, 200, map[string]string{"logs": logs})
}

func (a *App) devices(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	c := exec.CommandContext(ctx, nvidiaSMI(), "--query-gpu=name,driver_version,memory.total,memory.used", "--format=csv,noheader,nounits")
	setProcess(c)
	b, err := c.Output()
	devSummary := detectDevice(ctx)
	info := map[string]any{
		"os":              runtime.GOOS,
		"arch":            runtime.GOARCH,
		"cpu":             true,
		"metal":           runtime.GOOS == "darwin" && runtime.GOARCH == "arm64",
		"cuda":            err == nil,
		"memory":          "unknown",
		"memory_bytes":    devSummary.Total,
		"available_bytes": devSummary.Available,
		"gpus":            []any{},
		"gpu_details":     devSummary.GPUs,
	}
	info["cpu_cores"] = runtime.NumCPU()
	if runtime.GOOS == "windows" {
		info["vc_runtime"] = vcRuntimeAvailable()
	}
	if devSummary.Total > 0 {
		info["memory"] = fmt.Sprintf("%.1f GiB", float64(devSummary.Total)/(1<<30))
	}
	if devSummary.Available > 0 {
		info["memory_available"] = fmt.Sprintf("%.1f GiB", float64(devSummary.Available)/(1<<30))
	}
	if err == nil && strings.TrimSpace(string(b)) != "" {
		info["gpus"] = strings.Split(strings.TrimSpace(string(b)), "\n")
	} else {
		info["cuda_reason"] = "nvidia_driver_unavailable"
		if len(devSummary.GPUs) > 0 {
			lines := make([]string, 0, len(devSummary.GPUs))
			for _, g := range devSummary.GPUs {
				lines = append(lines, fmt.Sprintf("%s, %s, %d, 0", g.Name, g.Driver, g.Total>>20))
			}
			info["gpus"] = lines
		}
	}
	writeJSON(w, 200, info)
}
