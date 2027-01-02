package store

import (
	"database/sql"
	"os"
	"path/filepath"
)

// CheckpointStats holds the result of PRAGMA wal_checkpoint(TRUNCATE).
type CheckpointStats struct {
	Exists       bool `json:"exists"`
	Checkpointed bool `json:"checkpointed"`
	Busy         int  `json:"busy"`
	LogFrames    int  `json:"log"`
	MovedFrames  int  `json:"moved"`
}

// CheckpointTruncate flushes WAL frames back into translation.sqlite3 and truncates the WAL file.
func (s *Store) CheckpointTruncate() (CheckpointStats, error) {
	if s == nil {
		return CheckpointStats{}, nil
	}
	s.mu.RLock()
	closed := s.closed
	db := s.db
	s.mu.RUnlock()
	if closed || db == nil {
		return CheckpointStats{}, nil
	}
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

// CheckpointFile runs PRAGMA wal_checkpoint(TRUNCATE) on an existing translation.sqlite3 file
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
