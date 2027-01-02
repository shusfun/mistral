package main

import (
	"errors"
	"os"
	"path/filepath"

	"github.com/shusfun/mistral/internal/app"
	"github.com/shusfun/mistral/internal/auth"
)

const (
	authDBFileName         = "auth.db"
	instanceLockName       = "instance.lock"
	defaultIdleDaysOffline = 90
)

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func acquireOfflineLock(dataDir string, d deps) (func(), error) {
	lock, err := d.acquireLock(dataDir)
	if err != nil {
		return nil, errWithCode(exitRuntime, "实例正在运行但无法连接")
	}
	return lock.Release, nil
}

func withOfflineStore(dataDir string, d deps, createIfMissing bool, fn func(s *auth.Store) error) (bool, error) {
	hotDir := app.ResolveHotDir(dataDir)
	dbPath := filepath.Join(hotDir, authDBFileName)
	lockPath := filepath.Join(hotDir, instanceLockName)
	dbExists := fileExists(dbPath)
	lockExists := fileExists(lockPath)

	// Avoid creating dataDir / instance.lock / auth.db when nothing exists and caller allows empty result.
	if !dbExists && !lockExists && !createIfMissing {
		return false, nil
	}

	release, err := acquireOfflineLock(dataDir, d)
	if err != nil {
		return false, err
	}
	defer release()

	if !fileExists(dbPath) && !createIfMissing {
		return false, nil
	}

	store, err := auth.Open(hotDir, auth.Options{})
	if err != nil {
		return false, errWithCode(exitRuntime, "打开 auth.db 失败: %v", err)
	}
	defer func() { _ = store.Close() }()

	if err := fn(store); err != nil {
		return true, err
	}
	return true, nil
}

func grantToView(g auth.Grant) ClientView {
	scopes := make([]string, len(g.Scopes))
	copy(scopes, g.Scopes)
	return ClientView{
		ID:                  g.ID,
		ClientType:          g.ClientType,
		ClientID:            g.ClientID,
		DisplayName:         g.DisplayName,
		Label:               g.Label,
		ClientVersion:       g.ClientVersion,
		TokenHint:           g.TokenHint,
		Scopes:              scopes,
		ApprovedExe:         g.ApprovedExe,
		ApprovedSigner:      g.ApprovedSigner,
		ApprovedSignerValid: g.ApprovedSignerValid,
		ApprovedParent:      g.ApprovedParent,
		FirstAuthorizedAt:   g.FirstAuthorizedAt,
		LastReauthorizedAt:  g.LastReauthorizedAt,
		ReauthorizeCount:    g.ReauthorizeCount,
		LastUsedAt:          g.LastUsedAt,
		LastUsedExe:         g.LastUsedExe,
		ExpiresPolicy:       g.ExpiresPolicy,
		ExpiresAt:           auth.ExpiresAt(g),
		Status:              g.Status,
		EndedAt:             g.EndedAt,
		EndReason:           g.EndReason,
		Online:              false,
		Migrated:            g.Migrated,
	}
}

func offlineListClients(dataDir string, includeAll bool, d deps) ([]ClientView, error) {
	filter := "active"
	if includeAll {
		filter = "all"
	}
	views := []ClientView{}
	_, err := withOfflineStore(dataDir, d, false, func(s *auth.Store) error {
		grants := s.List(filter)
		views = make([]ClientView, 0, len(grants))
		for _, g := range grants {
			views = append(views, grantToView(g))
		}
		return nil
	})
	return views, err
}

func offlineShowClient(dataDir, id string, d deps) (ClientView, error) {
	var view ClientView
	opened, err := withOfflineStore(dataDir, d, false, func(s *auth.Store) error {
		g, ok := s.Get(id)
		if !ok {
			return errWithCode(exitNotFound, "客户端不存在: %s", id)
		}
		view = grantToView(g)
		return nil
	})
	if err != nil {
		return ClientView{}, err
	}
	if !opened {
		return ClientView{}, errWithCode(exitNotFound, "客户端不存在: %s", id)
	}
	return view, nil
}

func offlineRenameClient(dataDir, id, name string, d deps) error {
	opened, err := withOfflineStore(dataDir, d, false, func(s *auth.Store) error {
		_, uErr := s.Update(id, &name, nil)
		if errors.Is(uErr, auth.ErrNotFound) {
			return errWithCode(exitNotFound, "客户端不存在: %s", id)
		}
		return uErr
	})
	if err != nil {
		return err
	}
	if !opened {
		return errWithCode(exitNotFound, "客户端不存在: %s", id)
	}
	return nil
}

func offlineRevokeClient(dataDir, id string, d deps) error {
	opened, err := withOfflineStore(dataDir, d, false, func(s *auth.Store) error {
		_, rErr := s.Revoke(id, auth.EndCLI)
		if errors.Is(rErr, auth.ErrNotFound) {
			return errWithCode(exitNotFound, "客户端不存在: %s", id)
		}
		return rErr
	})
	if err != nil {
		return err
	}
	if !opened {
		return errWithCode(exitNotFound, "客户端不存在: %s", id)
	}
	return nil
}

func offlineRevokeBatch(dataDir string, req batchRevokeRequest, d deps) (int, error) {
	reason := auth.EndCLI
	match := func(g auth.Grant) bool {
		return g.ClientType == req.ClientType
	}
	if req.All {
		reason = auth.EndRevokeAll
		match = func(auth.Grant) bool { return true }
	}

	var count int
	_, err := withOfflineStore(dataDir, d, false, func(s *auth.Store) error {
		revoked, rErr := s.RevokeWhere(match, reason)
		if rErr != nil {
			return rErr
		}
		count = len(revoked)
		return nil
	})
	return count, err
}

func offlinePruneClients(dataDir string, d deps) (int, error) {
	var count int
	_, err := withOfflineStore(dataDir, d, false, func(s *auth.Store) error {
		n, pErr := s.Prune()
		if pErr != nil {
			return pErr
		}
		count = n
		return nil
	})
	return count, err
}

func offlineGetPolicy(dataDir string, d deps) (int, error) {
	days := defaultIdleDaysOffline
	_, err := withOfflineStore(dataDir, d, false, func(s *auth.Store) error {
		days = s.IdleDays()
		return nil
	})
	return days, err
}

func offlineSetPolicy(dataDir string, days int, d deps) error {
	_, err := withOfflineStore(dataDir, d, true, func(s *auth.Store) error {
		return s.SetIdleDays(days)
	})
	return err
}

func offlineStatus(dataDir string, d deps) (int, error) {
	active := 0
	_, err := withOfflineStore(dataDir, d, false, func(s *auth.Store) error {
		active = len(s.List("active"))
		return nil
	})
	return active, err
}
