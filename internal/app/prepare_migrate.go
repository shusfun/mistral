package app

import (
	"context"
	"net/http"
	"path/filepath"
	"time"

	"github.com/shusfun/mistral/internal/auth"
	"github.com/shusfun/mistral/internal/store"
)

const prepareMigrateWaitTimeout = 10 * time.Second

// DBCheckpointResult describes the WAL checkpoint outcome for one SQLite database.
type DBCheckpointResult struct {
	Status       string `json:"status"` // "checkpointed" | "skipped" | "error"
	Exists       bool   `json:"exists"`
	Busy         int    `json:"busy"`
	LogFrames    int    `json:"log"`
	Checkpointed int    `json:"checkpointed"`
	Error        string `json:"error,omitempty"`
}

// CheckpointSummary groups checkpoint results for all mistral SQLite databases.
type CheckpointSummary struct {
	AuthDB        DBCheckpointResult `json:"auth_db"`
	TranslationDB DBCheckpointResult `json:"translation_db"`
}

// PrepareMigrateResult is returned by berth.prepare_migrate.
type PrepareMigrateResult struct {
	OK                    bool              `json:"ok"`
	Mode                  string            `json:"mode"` // "service" | "offline"
	CancelledTasks        []string          `json:"cancelled_tasks"`
	CancelledCount        int               `json:"cancelled_count"`
	PendingCancelledCount int               `json:"pending_cancelled_count"`
	Checkpointed          CheckpointSummary `json:"checkpointed"`
	Error                 string            `json:"error,omitempty"`
}

func authCheckpointResult(st auth.CheckpointStats, err error) DBCheckpointResult {
	if err != nil {
		return DBCheckpointResult{Status: "error", Exists: st.Exists, Error: err.Error()}
	}
	if !st.Exists || !st.Checkpointed {
		return DBCheckpointResult{Status: "skipped", Exists: st.Exists}
	}
	return DBCheckpointResult{
		Status:       "checkpointed",
		Exists:       true,
		Busy:         st.Busy,
		LogFrames:    st.LogFrames,
		Checkpointed: st.MovedFrames,
	}
}

func storeCheckpointResult(st store.CheckpointStats, err error) DBCheckpointResult {
	if err != nil {
		return DBCheckpointResult{Status: "error", Exists: st.Exists, Error: err.Error()}
	}
	if !st.Exists || !st.Checkpointed {
		return DBCheckpointResult{Status: "skipped", Exists: st.Exists}
	}
	return DBCheckpointResult{
		Status:       "checkpointed",
		Exists:       true,
		Busy:         st.Busy,
		LogFrames:    st.LogFrames,
		Checkpointed: st.MovedFrames,
	}
}

func isMigrateCancelableOpKind(kind string) bool {
	switch kind {
	case "install", "ocr_install", "import", "prepare", "fallback_cpu":
		return true
	default:
		return false
	}
}

// CheckpointStorageDatabases checkpoints existing auth.db and translation.sqlite3
// inside hotDir without creating either database if it does not exist.
func CheckpointStorageDatabases(hotDir string) (CheckpointSummary, error) {
	resolvedHot := ResolveHotDir(hotDir)
	authStats, authErr := auth.CheckpointFile(filepath.Join(resolvedHot, "auth.db"))
	transStats, transErr := store.CheckpointFile(filepath.Join(resolvedHot, "translation.sqlite3"))
	summary := CheckpointSummary{
		AuthDB:        authCheckpointResult(authStats, authErr),
		TranslationDB: storeCheckpointResult(transStats, transErr),
	}
	if authErr != nil {
		return summary, authErr
	}
	if transErr != nil {
		return summary, transErr
	}
	return summary, nil
}

// PrepareMigrateOffline handles berth.prepare_migrate when the mistral HTTP service is not running.
func PrepareMigrateOffline(dataDir string) (PrepareMigrateResult, error) {
	summary, err := CheckpointStorageDatabases(dataDir)
	res := PrepareMigrateResult{
		OK:             err == nil,
		Mode:           "offline",
		CancelledTasks: []string{},
		Checkpointed:   summary,
	}
	if err != nil {
		res.Error = err.Error()
	}
	return res, err
}

func (a *App) cancelDownloadInstallTasks(ctx context.Context) (cancelled []string, pending int) {
	root := a.root()
	targets := append([]*App{root}, root.children()...)

	type activeTask struct {
		app *App
		id  string
	}
	var toCancel []activeTask
	cancelled = []string{}

	for _, target := range targets {
		target.mu.Lock()
		for _, op := range target.operations {
			if op.State != "running" || !isMigrateCancelableOpKind(op.Kind) {
				continue
			}
			if target.cancels[op.ID] != nil {
				toCancel = append(toCancel, activeTask{app: target, id: op.ID})
				cancelled = append(cancelled, op.ID)
			}
		}
		target.mu.Unlock()
	}
	if len(toCancel) == 0 {
		return cancelled, 0
	}

	sub, unsub := root.subscribeEvents()
	defer unsub()

	for _, task := range toCancel {
		task.app.cancelOperation(task.id)
	}

	countPending := func() int {
		rem := 0
		for _, task := range toCancel {
			task.app.mu.Lock()
			if task.app.cancels[task.id] != nil {
				rem++
			}
			task.app.mu.Unlock()
		}
		return rem
	}

	waitCtx, cancel := context.WithTimeout(ctx, prepareMigrateWaitTimeout)
	defer cancel()

	for {
		pending = countPending()
		if pending == 0 {
			return cancelled, 0
		}
		select {
		case <-waitCtx.Done():
			return cancelled, countPending()
		case <-sub:
		}
	}
}

// PrepareMigrate cancels active download/install tasks and runs PRAGMA wal_checkpoint(TRUNCATE)
// on existing SQLite databases so the host can execute Phase 2 delta sync safely (ADR 0159).
func (a *App) PrepareMigrate(ctx context.Context) (PrepareMigrateResult, error) {
	root := a.root()
	cancelled, pending := root.cancelDownloadInstallTasks(ctx)

	hotDir := root.storageDirs().Hot
	root.mu.Lock()
	authSt := root.authStore
	transSt := root.store
	stats := root.stats
	root.mu.Unlock()

	var (
		authStats auth.CheckpointStats
		authErr   error
	)
	if authSt != nil {
		authStats, authErr = authSt.CheckpointTruncate()
		if authErr == nil && !authStats.Exists {
			authStats, authErr = auth.CheckpointFile(filepath.Join(hotDir, "auth.db"))
		}
	} else {
		authStats, authErr = auth.CheckpointFile(filepath.Join(hotDir, "auth.db"))
	}

	var (
		transStats store.CheckpointStats
		transErr   error
	)
	if transSt != nil {
		if stats != nil && stats.isDirty() {
			_ = stats.flush(transSt, time.Now())
		}
		_ = transSt.Flush()
		transStats, transErr = transSt.CheckpointTruncate()
	} else {
		transStats, transErr = store.CheckpointFile(filepath.Join(hotDir, "translation.sqlite3"))
	}

	summary := CheckpointSummary{
		AuthDB:        authCheckpointResult(authStats, authErr),
		TranslationDB: storeCheckpointResult(transStats, transErr),
	}
	res := PrepareMigrateResult{
		OK:                    authErr == nil && transErr == nil,
		Mode:                  "service",
		CancelledTasks:        cancelled,
		CancelledCount:        len(cancelled),
		PendingCancelledCount: pending,
		Checkpointed:          summary,
	}
	if authErr != nil {
		res.Error = authErr.Error()
		return res, authErr
	}
	if transErr != nil {
		res.Error = transErr.Error()
		return res, transErr
	}
	return res, nil
}

func (a *App) prepareMigrateHandler(w http.ResponseWriter, r *http.Request) {
	res, err := a.PrepareMigrate(r.Context())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, res)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
