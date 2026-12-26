package app

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/auth"
	"github.com/shusfun/mistral/internal/store"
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
	channelViews := make([]ChannelView, len(c.Channels))
	for i, ch := range c.Channels {
		channelViews[i] = channelToView(ch)
	}
	c.Token = ""
	c.Channels = nil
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
	updateResult := a.cachedUpdateStatus()
	views := a.deploymentViews()
	fingerprint := ""
	for _, v := range views {
		if v.Model == c.Model {
			fingerprint = v.Fingerprint
			break
		}
	}
	var storeStat any
	if ss, ok := a.root().cachedStoreStatus(); ok {
		storeStat = ss
	}
	health := a.root().routeHealthSnapshot()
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
	credPending := a.root().credentialsPending
	// 只读已打开的翻译库，不为计数去懒创建（插件模式空闲零写入）。
	glossaryStore := a.root().store
	a.root().mu.Unlock()
	glossaryPending := 0
	if glossaryStore != nil {
		if n, err := glossaryStore.CountGlossaryPending(); err == nil {
			glossaryPending = n
		}
	}
	backendDec := a.getBackendDecision()
	if backendDec != nil && backendDec.Backend != "" && c.Backend == "auto" {
		selectedBackend = backendDec.Backend
	}
	isAdmin := a.isAdminRequest(r)
	resp := map[string]any{
		"status":                s,
		"settings":              c,
		"channels":              channelViews,
		"route_order":           c.RouteOrder,
		"cold_start_fastlane":   c.ColdStartFastlane,
		"cache_fallback_any":    c.CacheFallbackAny,
		"route_health":          health,
		"primary_route":         a.root().primaryRouteForRouting("", health),
		"reauth_required":       reauthReq,
		"reauth_reason":         reauthReason,
		"recovered_from_backup": recovered,
		"evicted_deployments":   evicted,
		"temp_storage":          a.cachedTempStorage(),
		"translation_store":     storeStat,
		"extension":             a.root().extensionStatusSnapshotFor(isAdmin),
		"extension_version":     a.root().ExtensionBundleVersion(),
		"ocr":                   a.root().ensureOCRSupervisor().Status(),
		"operations":            ops,
		"platform":              runtime.GOOS + "/" + runtime.GOARCH,
		"version":               Version,
		"instance":              a.instance(),
		"model_revision":        revision,
		"deployment_revision":   fingerprint,
		"deployments":           views,
		"endpoint":              endpoint,
		"selected_backend":      selectedBackend,
		"backend_decision":      backendDec,
		"update_result":         updateResult,
		"plugin_mode":           pluginMode,
		"glossary":              map[string]int{"pending": glossaryPending},
	}
	if isAdmin {
		if rawTok := a.root().token(); rawTok != "" {
			resp["manager_token_hint"] = auth.TokenHint(rawTok)
		}
	}
	if credPending != "" {
		resp["credentials_pending"] = credPending
	}
	if UpdateRepository != "" && !pluginMode {
		resp["update_release_url"] = "https://github.com/" + UpdateRepository + "/releases/latest"
	}
	writeJSON(w, 200, resp)
}

type settingsPatch struct {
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
	ColdStartFastlane     *bool     `json:"cold_start_fastlane"`
	CacheFallbackAny      *bool     `json:"cache_fallback_any"`
	DefaultTargetLang     *string   `json:"default_target_lang"`
	ProtectedTerms        *[]string `json:"protected_terms"`
	CacheBudgetBytes      *int64    `json:"cache_budget_bytes"`
	ScreenshotHotkey      *string   `json:"screenshot_hotkey"`
	LaunchAtLogin         *bool     `json:"launch_at_login"`
	CloudImageConfirmed   *bool     `json:"cloud_image_confirmed"`
}

type settingsApplyOpts struct {
	resetWhenStopped        bool
	clearLaunchAtLoginIfSet bool
}

func (a *App) applySettings(v settingsPatch, opts settingsApplyOpts) (int, string, Config) {
	a.lifecycle.Lock()
	defer a.lifecycle.Unlock()
	a.mu.Lock()
	if !opts.resetWhenStopped && a.engine != nil && (v.Backend != nil && *v.Backend != a.config.Backend || v.Model != nil && *v.Model != a.config.Model || v.ModelVersion != nil && *v.ModelVersion != a.config.ModelVersion) {
		a.mu.Unlock()
		return 409, "stop_before_switch", Config{}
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
			return 400, "model_not_installed", Config{}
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
	if v.Backend != nil && (!opts.resetWhenStopped || a.engine == nil) {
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
	if v.ColdStartFastlane != nil {
		a.config.ColdStartFastlane = *v.ColdStartFastlane
	}
	if v.CacheFallbackAny != nil {
		a.config.CacheFallbackAny = *v.CacheFallbackAny
	}
	if v.DefaultTargetLang != nil && strings.TrimSpace(*v.DefaultTargetLang) != "" {
		a.config.DefaultTargetLang = NormalizeRuleLang(*v.DefaultTargetLang)
	}
	if v.ProtectedTerms != nil {
		a.config.ProtectedTerms = cleanProtectedTerms(*v.ProtectedTerms)
	}
	var updatedBudget int64
	if v.CacheBudgetBytes != nil {
		a.config.CacheBudgetBytes = *v.CacheBudgetBytes
		updatedBudget = *v.CacheBudgetBytes
	}
	if v.ScreenshotHotkey != nil {
		a.config.ScreenshotHotkey = strings.TrimSpace(*v.ScreenshotHotkey)
	}
	launchTarget := v.LaunchAtLogin
	if launchTarget == nil && opts.clearLaunchAtLoginIfSet && a.config.LaunchAtLogin {
		f := false
		launchTarget = &f
	}
	if launchTarget != nil {
		if err := setLaunchAtLogin(*launchTarget); err != nil {
			a.mu.Unlock()
			return 500, err.Error(), Config{}
		}
		a.config.LaunchAtLogin = *launchTarget
	}
	if v.CloudImageConfirmed != nil {
		a.config.CloudImageConfirmed = *v.CloudImageConfirmed
	}
	c := a.config
	c.Token = ""
	c.Channels = nil
	a.mu.Unlock()
	if resetCD {
		a.resetCooldown()
	}
	if updatedBudget > 0 {
		if st := a.root().ensureTranslationStore(); st != nil {
			st.SetBudgetBytes(updatedBudget)
			a.root().invalidateStoreStatusCache()
		}
	}
	if err := a.save(); err != nil {
		return 500, "settings_write_failed", Config{}
	}
	if v.Language != nil {
		a.mu.Lock()
		desktop := a.desktop
		a.mu.Unlock()
		if desktop != nil {
			desktop.RefreshMenus()
		}
	}
	a.root().notifyEventSubscribers()
	return 0, "", c
}

func (a *App) settings(w http.ResponseWriter, r *http.Request) {
	var v settingsPatch
	if status, code := decodeStrict(w, r, 1<<20, &v); status != 0 {
		fail(w, status, code)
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
	if status, code, _ := a.applySettings(v, settingsApplyOpts{}); status != 0 {
		fail(w, status, code)
		return
	}
	a.status(w, r)
}

// settingsReset restores user-tunable settings to defaults (admin only).
// Reset fields: theme, backend (when engine is stopped), auto_start, idle_minutes
// (30 standalone / pluginDefaultIdleMinutes in plugin mode), mirrors,
// max_running_deployments, cold_start_fastlane, cache_fallback_any,
// default_target_lang ("zh-CN"), cache_budget_bytes (DefaultModelBudgetBytes),
// screenshot_hotkey, launch_at_login (standalone only), cloud_image_confirmed.
// Preserved fields: channels, route_order, token, allowed_extensions,
// protected_terms, glossary_curate, language (needed by first-run prompt),
// deployments/model/engine references, highest_seen_version/update_release_epoch,
// and translation cache data.
func (a *App) settingsReset(w http.ResponseWriter, r *http.Request) {
	if !a.isAdminRequest(r) {
		fail(w, http.StatusForbidden, "admin_required")
		return
	}
	if r.Body != nil && r.ContentLength != 0 {
		var body struct{}
		if status, code := decodeStrict(w, r, 16*1024, &body); status != 0 {
			fail(w, status, code)
			return
		}
	}
	pluginMode := a.root().isPluginMode()
	defaultIdle := 30
	if pluginMode {
		defaultIdle = pluginDefaultIdleMinutes
	}
	theme := "system"
	backend := "auto"
	autoStart := true
	var mirrors []string
	maxRunning := 0
	fastlane := true
	fallbackAny := true
	defaultLang := "zh-CN"
	defaultBudget := int64(store.DefaultModelBudgetBytes)
	hotkey := ""
	cloudConfirmed := false
	patch := settingsPatch{
		Theme:                 &theme,
		Backend:               &backend,
		AutoStart:             &autoStart,
		IdleMinutes:           &defaultIdle,
		Mirrors:               &mirrors,
		MaxRunningDeployments: &maxRunning,
		ColdStartFastlane:     &fastlane,
		CacheFallbackAny:      &fallbackAny,
		DefaultTargetLang:     &defaultLang,
		CacheBudgetBytes:      &defaultBudget,
		ScreenshotHotkey:      &hotkey,
		CloudImageConfirmed:   &cloudConfirmed,
	}
	status, code, c := a.applySettings(patch, settingsApplyOpts{
		resetWhenStopped:        true,
		clearLaunchAtLoginIfSet: !pluginMode,
	})
	if status != 0 {
		fail(w, status, code)
		return
	}
	writeJSON(w, 200, map[string]any{"settings": c})
}

func (a *App) events(w http.ResponseWriter, r *http.Request) {
	if isDesktopInProcessRequest(r) {
		fail(w, http.StatusNotImplemented, "streaming_unsupported")
		return
	}
	f, ok := w.(http.Flusher)
	if !ok {
		fail(w, http.StatusNotImplemented, "streaming_unsupported")
		return
	}
	root := a.root()
	root.activeSSE.Add(1)
	defer root.activeSSE.Add(-1)
	isAdmin := a.isAdminRequest(r)
	grantID := ""
	if g, ok := a.clientGrantFromRequest(r); ok {
		grantID = g.ID
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	sub, unsub := a.subscribeSSEWithGrant(isAdmin, grantID)
	defer unsub()
	flushPending := func() bool {
		statusFrame, liveFrame, ping, closed := sub.drain()
		if closed {
			return false
		}
		wrote := false
		if statusFrame != nil {
			if _, err := w.Write(statusFrame); err != nil {
				return false
			}
			wrote = true
		}
		if liveFrame != nil {
			if _, err := w.Write(liveFrame); err != nil {
				return false
			}
			wrote = true
		}
		if ping && !wrote {
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return false
			}
			wrote = true
		}
		if wrote {
			f.Flush()
		}
		return true
	}
	if !flushPending() {
		return
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-a.closed:
			return
		case <-sub.notify:
			if !flushPending() {
				return
			}
		}
	}
}

func (a *App) managerLogs(w http.ResponseWriter, _ *http.Request) {
	a.mu.Lock()
	dataDir := a.dataDir
	secrets := a.secretValuesLocked()
	a.mu.Unlock()
	logs := readLogTailRedacted(filepath.Join(dataDir, "manager.log"), 64<<10, secrets)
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
