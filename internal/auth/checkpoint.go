package auth

import (
	"database/sql"
	"os"
	"path/filepath"

	"github.com/shusfun/mistral/internal/safefs"
)

// CheckpointStats holds the result of PRAGMA wal_checkpoint(TRUNCATE).
type CheckpointStats struct {
	Exists       bool `json:"exists"`
	Checkpointed bool `json:"checkpointed"`
	Busy         int  `json:"busy"`
	LogFrames    int  `json:"log"`
	MovedFrames  int  `json:"moved"`
}

// CheckpointTruncate flushes WAL frames back into auth.db and truncates the WAL file.
// If auth.db has not been created yet (s.db == nil), it returns without creating any file.
func (s *Store) CheckpointTruncate() (CheckpointStats, error) {
	if s == nil {
		return CheckpointStats{}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return CheckpointStats{}, nil
	}
	var busy, logFrames, movedFrames int
	if err := s.db.QueryRow(`PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &logFrames, &movedFrames); err != nil {
		return CheckpointStats{Exists: true}, err
	}
	return CheckpointStats{
		Exists:       true,
		Checkpointed: true,
		Busy:         busy,
		LogFrames:    logFrames,
		MovedFrames:  movedFrames,
	}, nil
}

// CheckpointFile runs PRAGMA wal_checkpoint(TRUNCATE) on an existing auth.db file
// without creating the database or running migrations if it does not exist.
func CheckpointFile(dbPath string) (CheckpointStats, error) {
	absPath, err := filepath.Abs(dbPath)
	if err != nil {
		return CheckpointStats{}, err
	}
	info, err := os.Stat(absPath)
	if err != nil {
		if os.IsNotExist(err) {
			return CheckpointStats{}, nil
		}
		return CheckpointStats{}, err
	}
	if info.IsDir() {
		return CheckpointStats{}, nil
	}
	if err := safefs.ValidatePath(absPath); err != nil {
		return CheckpointStats{}, err
	}
	dsn := absPath + "?_pragma=busy_timeout(5000)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return CheckpointStats{Exists: true}, err
	}
	defer func() { _ = db.Close() }()
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	var busy, logFrames, movedFrames int
	if err := db.QueryRow(`PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &logFrames, &movedFrames); err != nil {
		return CheckpointStats{Exists: true}, err
	}
	return CheckpointStats{
		Exists:       true,
		Checkpointed: true,
		Busy:         busy,
		LogFrames:    logFrames,
		MovedFrames:  movedFrames,
	}, nil
}
