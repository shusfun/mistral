package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	archiveutil "github.com/shusfun/mistral/internal/archive"
	"github.com/shusfun/mistral/internal/download"
	"github.com/shusfun/mistral/internal/safefs"
	"github.com/shusfun/mistral/internal/update"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func (a *App) isUpdating() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.updating
}

func (a *App) setUpdating(v bool) {
	a.mu.Lock()
	a.updating = v
	a.mu.Unlock()
}

func (a *App) manifest(ctx context.Context) (update.Manifest, error) {
	return a.UpdateManifest(ctx)
}

var (
	updateManifestURL string
	updateHTTPClient  *http.Client
)

// UpdateManifest is shared by native and HTTP update entry points.
func (a *App) UpdateManifest(ctx context.Context) (update.Manifest, error) {
	if a.isPluginMode() {
		return update.Manifest{}, fmt.Errorf("plugin_managed_updates")
	}
	if UpdateRepository == "" {
		return update.Manifest{}, fmt.Errorf("update_repository_unconfigured")
	}
	manifestURL := updateManifestURL
	if manifestURL == "" {
		manifestURL = "https://github.com/" + UpdateRepository + "/releases/latest/download/release-manifest.json"
	}
	m, err := update.FetchSignedSources(ctx, updateHTTPClient, manifestURL, UpdatePublicKey, a.Mirrors())
	if err != nil {
		return m, err
	}
	if err := a.acceptVerifiedUpdateManifest(ctx, m); err != nil {
		return update.Manifest{}, err
	}
	return m, nil
}

func (a *App) acceptVerifiedUpdateManifest(ctx context.Context, m update.Manifest) error {
	if m.ReleaseEpoch != update.ReleaseEpoch {
		return fmt.Errorf("update_release_epoch_mismatch")
	}
	a.mu.Lock()
	highest := a.config.HighestSeenVersion
	previousEpoch := a.config.UpdateReleaseEpoch
	if previousEpoch > m.ReleaseEpoch || (previousEpoch == m.ReleaseEpoch && highest != "" && update.IsNewer(m.Version, highest)) {
		a.mu.Unlock()
		return fmt.Errorf("manifest_replay_rejected")
	}
	changed := previousEpoch < m.ReleaseEpoch || highest == "" || update.IsNewer(highest, m.Version)
	if changed {
		a.config.UpdateReleaseEpoch = m.ReleaseEpoch
		a.config.HighestSeenVersion = m.Version
	}
	a.mu.Unlock()
	if changed {
		if err := a.save(); err != nil {
			return err
		}
	}
	if previousEpoch < m.ReleaseEpoch {
		update.Phase(ctx, "release_epoch_migrated", UpdateRepository)
	}
	return nil
}

var startUpdateHelper = func(a *App, helper, request string) error {
	c := exec.Command(helper, "--request", request)
	setProcess(c)
	if err := c.Start(); err != nil {
		return err
	}
	go func() { time.Sleep(time.Second); a.Close(); os.Exit(0) }()
	return nil
}

func (a *App) classifyUpdateCheckError(err error) (code, detail string) {
	if err == nil {
		return "", ""
	}
	raw := err.Error()
	if isControlledErrorCode(raw) {
		var inner string
		if unwrapped := errors.Unwrap(err); unwrapped != nil && unwrapped.Error() != raw {
			inner = a.sanitizeDetail(unwrapped.Error())
		}
		return raw, inner
	}
	return "update_check_failed", a.sanitizeDetail(raw)
}

func (a *App) recordUpdateCheck(version string) string {
	root := a.root()
	checkedAt := time.Now().UTC().Format(time.RFC3339)
	checkedVer := strings.TrimSpace(version)
	root.mu.Lock()
	root.lastCheckedAt = checkedAt
	root.lastCheckedVersion = checkedVer
	root.mu.Unlock()
	_ = root.save()
	root.invalidateUpdateStatusCache()
	root.notifyEventSubscribers()
	return checkedAt
}

func (a *App) updateCheck(w http.ResponseWriter, r *http.Request) {
	if a.isPluginMode() {
		fail(w, 409, "plugin_managed_updates")
		return
	}
	r = r.WithContext(update.WithTrace(r.Context(), r.Header.Get("traceparent"), nil))
	a.mu.Lock()
	desktop := a.desktop
	a.mu.Unlock()
	// Clear stale update-status.json when user explicitly triggers a fresh update check (M-23).
	_ = safefs.Remove(filepath.Join(a.dataDir, "update-status.json"))
	a.root().invalidateUpdateStatusCache()
	if desktop != nil {
		v, e := desktop.CheckUpdate(r.Context())
		if e != nil {
			a.recordUpdateCheck("")
			code, detail := a.classifyUpdateCheckError(e)
			failDetail(w, 502, code, detail)
			return
		}
		if m, ok := v.(map[string]any); ok {
			if _, hasNotes := m["notes"]; !hasNotes {
				notes := ""
				if mf, ok := m["manifest"].(map[string]any); ok {
					if n, ok := mf["notes"].(string); ok {
						notes = n
					}
				}
				m["notes"] = notes
			}
			checkedVer := ""
			if mf, ok := m["manifest"].(map[string]any); ok {
				if ver, ok := mf["version"].(string); ok {
					checkedVer = strings.TrimSpace(ver)
				}
			}
			if checkedVer == "" {
				if avail, ok := m["available"].(bool); ok && !avail {
					if cur, ok := m["current"].(string); ok {
						checkedVer = strings.TrimSpace(cur)
					}
				}
			}
			checkedAt := a.recordUpdateCheck(checkedVer)
			m["last_checked_at"] = checkedAt
			if checkedVer != "" {
				m["last_checked_version"] = checkedVer
			}
			writeJSON(w, 200, m)
			return
		}
		a.recordUpdateCheck("")
		writeJSON(w, 200, v)
		return
	}
	m, e := a.manifest(r.Context())
	if e != nil {
		a.recordUpdateCheck("")
		code, detail := a.classifyUpdateCheckError(e)
		failDetail(w, 502, code, detail)
		return
	}
	checkedAt := a.recordUpdateCheck(m.Version)
	resp := map[string]any{
		"current":         Version,
		"available":       update.IsNewer(Version, m.Version),
		"notes":           m.Notes,
		"manifest":        m,
		"last_checked_at": checkedAt,
	}
	if strings.TrimSpace(m.Version) != "" {
		resp["last_checked_version"] = strings.TrimSpace(m.Version)
	}
	writeJSON(w, 200, resp)
}

func pruneOldUpdatePackages(updatesDir, keepFile string) {
	entries, err := os.ReadDir(updatesDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if name == keepFile || name == "recovery" || name == "apply.json" {
			continue
		}
		if strings.HasSuffix(name, ".update.zip") || strings.HasSuffix(name, ".update.tar.zst") || strings.Contains(name, "-mistral-updater") {
			_ = safefs.RemoveAll(filepath.Join(updatesDir, name))
		}
	}
}

func (a *App) updateInstall(w http.ResponseWriter, r *http.Request) {
	if a.isPluginMode() {
		fail(w, 409, "plugin_managed_updates")
		return
	}
	a.mu.Lock()
	desktop := a.desktop
	a.mu.Unlock()
	if desktop != nil {
		fail(w, 409, "desktop_action_required")
		return
	}
	var reqBody struct {
		Force bool `json:"force"`
	}
	if r.ContentLength > 0 {
		if status, code := decodeStrict(w, r, 1<<20, &reqBody); status != 0 {
			fail(w, status, code)
			return
		}
	}
	a.taskStart.Lock()
	defer a.taskStart.Unlock()
	if conflict, ok := a.exclusiveTaskConflict("update"); ok {
		failTaskConflict(w, conflict)
		return
	}
	// Protect active translation requests unless force: true is explicitly confirmed (M-S07).
	if active := a.activeRequestCount(); active > 0 && !reqBody.Force {
		writeJSON(w, 409, map[string]any{
			"error": map[string]any{
				"code":            "active_requests_running",
				"active_requests": active,
			},
		})
		return
	}
	a.root().invalidateUpdateStatusCache()
	op := a.operation("update", r.Header.Get("traceparent"), func(ctx context.Context, id string) error {
		a.changeOp(id, func(o *Operation) { o.Step = "checking" })
		ctx = update.WithTrace(ctx, a.operationTrace(id), func(step, source string) { a.UpdatePhase(id, step, source) })
		m, e := a.manifest(ctx)
		if e != nil {
			code, detail := a.classifyUpdateCheckError(e)
			if detail != "" {
				return fmt.Errorf("%s: %s", code, detail)
			}
			return errors.New(code)
		}
		if !update.IsNewer(Version, m.Version) {
			return ErrAlreadyCurrent
		}
		var asset update.Asset
		for _, as := range m.Assets {
			if as.OS == runtime.GOOS && as.Arch == runtime.GOARCH && as.Kind == "update" {
				asset = as
			}
		}
		if asset.URL == "" {
			return fmt.Errorf("update_asset_missing")
		}
		if e = checkDiskSpace(a.dataDir, asset.Size*3); e != nil {
			return e
		}
		suffix := ".update.zip"
		if runtime.GOOS == "darwin" {
			suffix = ".update.tar.zst"
		}
		updatesDir := filepath.Join(a.dataDir, "updates")
		keepName := m.Version + suffix
		dest := filepath.Join(updatesDir, keepName)
		a.mu.Lock()
		urls := []string{asset.URL}
		for _, mirror := range a.config.Mirrors {
			urls = append(urls, strings.TrimRight(mirror, "/")+"/"+asset.URL)
		}
		a.mu.Unlock()
		e = download.Download(ctx, download.Request{
			Headers: http.Header{"Traceparent": []string{a.operationTrace(id)}},
			URLs:    urls,
			Dest:    dest,
			SHA256:  asset.SHA256,
			MaxSize: asset.Size,
			OnProgress: func(p download.Progress) {
				a.changeOp(id, func(o *Operation) {
					o.Progress = p.Done
					o.Total = p.Total
					o.Step = "downloading"
				})
			},
			OnStep: func(s string) {
				step := "downloading"
				if strings.Contains(s, "校验") {
					step = "verifying"
				}
				a.changeOp(id, func(o *Operation) { o.Step = step })
			},
		})
		if e != nil {
			if isControlledErrorCode(e.Error()) || errors.Is(e, context.Canceled) {
				return e
			}
			return fmt.Errorf("update_download_failed: %s", a.sanitizeDetail(e.Error()))
		}
		a.changeOp(id, func(o *Operation) { o.Step = "extracting" })
		pruneOldUpdatePackages(updatesDir, keepName)
		exe, e := os.Executable()
		if e != nil {
			return e
		}
		target := exe
		if runtime.GOOS == "darwin" {
			i := strings.Index(exe, ".app/")
			if i < 0 {
				return fmt.Errorf("macos_app_required")
			}
			target = exe[:i+4]
		}
		stage, helper, sidecars, e := stageUpdateArchive(dest, target, updatesDir, id)
		if e != nil {
			return e
		}
		req := update.ApplyRequest{ParentPID: os.Getpid(), PreviousInstance: a.instance(), Target: target, Staged: stage, Sidecars: sidecars, Executable: exe, Args: []string{"--addr", a.addr, "--data-dir", a.dataDir, "--no-open"}, HealthURL: "http://" + a.addr + "/healthz", Version: m.Version, StateFile: filepath.Join(a.dataDir, "update-status.json"), Traceparent: a.operationTrace(id)}
		b, e := json.Marshal(req)
		if e != nil {
			return e
		}
		request := filepath.Join(updatesDir, "apply.json")
		if e = os.WriteFile(request, b, 0600); e != nil {
			return e
		}
		if e = a.savePendingRestart(pendingRestartRecord{
			Version:     m.Version,
			Mode:        "web",
			OperationID: id,
			Target:      target,
			Staged:      stage,
			Helper:      helper,
			Request:     request,
			Archive:     dest,
		}); e != nil {
			return e
		}
		a.changeOp(id, func(o *Operation) {
			o.State = "pending_restart"
			o.Step = "ready_to_restart"
			o.AssetKind = "update"
			o.AssetID = m.Version
		})
		a.root().invalidateTempStorageCache()
		a.root().invalidateUpdateStatusCache()
		return ErrPendingRestart
	})
	op.Step = "checking"
	writeJSON(w, 202, op)
}

func stageUpdateArchive(dest, target, updatesDir, opID string) (stage, helper string, sidecars []string, err error) {
	stage = target + ".next"
	if err = safefs.RemoveAll(stage); err != nil {
		return "", "", nil, err
	}
	unpack := filepath.Join(filepath.Dir(target), ".mistral-unpack")
	if err = safefs.RemoveAll(unpack); err != nil {
		return "", "", nil, err
	}
	if err = archiveutil.Extract(dest, unpack, 512<<20); err != nil {
		_ = safefs.RemoveAll(unpack)
		return "", "", nil, err
	}
	staged := filepath.Join(unpack, "mistral.exe")
	if runtime.GOOS == "darwin" {
		staged = filepath.Join(unpack, "mistral.app")
	}
	if err = safefs.Rename(staged, stage); err != nil {
		_ = safefs.RemoveAll(unpack)
		return "", "", nil, err
	}
	cleanupSidecars := func() {
		for _, s := range sidecars {
			_ = safefs.RemoveAll(s + ".next")
		}
	}
	sidecarName := "mistralctl"
	if runtime.GOOS == "windows" {
		sidecarName += ".exe"
	}
	sidecarSrc := filepath.Join(unpack, sidecarName)
	if info, statErr := os.Lstat(sidecarSrc); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || info.IsDir() {
			_ = safefs.RemoveAll(unpack)
			return "", "", nil, fmt.Errorf("update_sidecar_invalid")
		}
		sidecarTarget := filepath.Join(filepath.Dir(target), sidecarName)
		sidecarStage := sidecarTarget + ".next"
		if err = safefs.RemoveAll(sidecarStage); err != nil {
			_ = safefs.RemoveAll(unpack)
			return "", "", nil, err
		}
		if err = safefs.Rename(sidecarSrc, sidecarStage); err != nil {
			_ = safefs.RemoveAll(unpack)
			return "", "", nil, err
		}
		sidecars = append(sidecars, sidecarTarget)
	} else if !errors.Is(statErr, os.ErrNotExist) {
		_ = safefs.RemoveAll(unpack)
		return "", "", nil, statErr
	}
	helperName := "mistral-updater"
	if runtime.GOOS == "windows" {
		helperName += ".exe"
	}
	helperSrc := filepath.Join(unpack, helperName)
	helper = filepath.Join(updatesDir, opID+"-"+helperName)
	b, readErr := os.ReadFile(helperSrc)
	_ = safefs.RemoveAll(unpack)
	if readErr != nil {
		cleanupSidecars()
		return "", "", nil, readErr
	}
	if err = os.WriteFile(helper, b, 0700); err != nil {
		cleanupSidecars()
		return "", "", nil, err
	}
	return stage, helper, sidecars, nil
}

func (a *App) updateRestart(w http.ResponseWriter, r *http.Request) {
	if a.isPluginMode() {
		fail(w, 409, "plugin_managed_updates")
		return
	}
	var reqBody struct {
		Force bool `json:"force"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if status, code := decodeStrict(w, r, 1<<20, &reqBody); status != 0 {
			fail(w, status, code)
			return
		}
	}
	if active := a.activeRequestCount(); active > 0 && !reqBody.Force {
		writeJSON(w, 409, map[string]any{
			"error": map[string]any{
				"code":            "active_requests_running",
				"active_requests": active,
			},
		})
		return
	}
	a.root().invalidateUpdateStatusCache()
	rec, ok := a.loadPendingRestart()
	if !ok || !isPendingRestartValid(rec) {
		fail(w, 409, "update_not_ready")
		return
	}
	a.mu.Lock()
	desktop := a.desktop
	a.mu.Unlock()
	if desktop != nil {
		restarter, ok := desktop.(interface {
			RestartUpdate(context.Context, string) error
		})
		if !ok {
			fail(w, 409, "desktop_action_required")
			return
		}
		a.setUpdating(true)
		if err := restarter.RestartUpdate(r.Context(), r.Header.Get("traceparent")); err != nil {
			a.setUpdating(false)
			code := "update_restart_failed"
			detail := a.sanitizeDetail(err.Error())
			if isControlledErrorCode(err.Error()) {
				code = err.Error()
				detail = ""
			}
			failDetail(w, 500, code, detail)
			return
		}
		a.clearPendingRestart()
		writeJSON(w, 202, map[string]bool{"ok": true})
		return
	}
	a.setUpdating(true)
	if err := startUpdateHelper(a, rec.Helper, rec.Request); err != nil {
		a.setUpdating(false)
		failDetail(w, 500, "update_restart_failed", a.sanitizeDetail(err.Error()))
		return
	}
	a.clearPendingRestart()
	writeJSON(w, 202, map[string]bool{"ok": true})
}
