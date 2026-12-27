package desktop

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/shusfun/mistral/internal/app"
	"github.com/shusfun/mistral/internal/safefs"
	"github.com/shusfun/mistral/internal/update"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/updater"
)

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
