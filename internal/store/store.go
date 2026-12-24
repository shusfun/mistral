package store

import (
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

//go:embed migrations/*.sql
var migrationFS embed.FS

type ValidatorFunc func(source, translation string) bool

type LookupItem struct {
	Source     string `json:"source"`
	SourceLang string `json:"source_lang"`
	TargetLang string `json:"target_lang"`
	Domain     string `json:"domain"`
}

type LookupOptions struct {
	PreferredScope string
	FallbackScope  string
	DictionaryOnly bool
}

type LookupResult struct {
	Translations []*string `json:"translations"`
	Sources      []string  `json:"sources"`
	Hits         int       `json:"hits"`
}

type ModelCacheEntry struct {
	Source      string
	Translation string
	SourceLang  string
	TargetLang  string
	Channel     string // "local" | "cloud"
	Scope       string
}

type RevisionEntry struct {
	KeyHex      string `json:"key,omitempty"`
	Source      string `json:"source"`
	Translation string `json:"translation"`
	SourceLang  string `json:"source_lang"`
	TargetLang  string `json:"target_lang"`
	Domain      string `json:"domain"`
	Revision    int    `json:"revision"`
	CreatedAt   int64  `json:"created_at"`
	TraceID     string `json:"trace_id,omitempty"`
}

type StoreStatus struct {
	Revisions         int            `json:"revisions"`
	Packs             int            `json:"packs"`
	PackEntries       int            `json:"pack_entries"`
	ModelEntries      int            `json:"model_entries"`
	LocalCacheEntries int            `json:"local_cache_entries"`
	CloudCacheEntries int            `json:"cloud_cache_entries"`
	ModelCacheBytes   int64          `json:"model_cache_bytes"`
	TotalBlockBytes   int64          `json:"total_block_bytes"`
	PendingEntries    int            `json:"pending_entries"`
	PendingBytes      int64          `json:"pending_bytes"`
	DroppedPending    int64          `json:"dropped_pending,omitempty"`
	BudgetBytes       int64          `json:"budget_bytes"`
	WriteError        string         `json:"write_error,omitempty"`
	Lookups           int64          `json:"lookups"`
	Hits              int64          `json:"hits"`
	PackList          []PackSummary  `json:"pack_list,omitempty"`
	Usage             UsageStoreView `json:"usage"`
}

type pendingModelItem struct {
	baseKey []byte
	entry   ModelCacheEntry
	bytes   int64
}

type Store struct {
	db        *sql.DB
	path      string
	validator ValidatorFunc

	mu             sync.Mutex
	budgetBytes    int64
	pending        map[string]pendingModelItem
	pendingBytes   int64
	droppedPending int64
	flushTimer     *time.Timer
	writeError     string
	closed         bool
	lookups        int64
	hits           int64

	hot     *ByteLRU[string]
	decoded *ByteLRU[*decodedBlock]
	quota   *QuotaGate
}

func Open(dbPath string, validator ValidatorFunc) (*Store, error) {
	if validator == nil {
		validator = func(_, t string) bool { return strings.TrimSpace(t) != "" }
	}
	absPath, err := filepath.Abs(dbPath)
	if err != nil {
		return nil, err
	}
	dsn := absPath + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-16384)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	s := &Store{
		db:          db,
		path:        absPath,
		validator:   validator,
		budgetBytes: DefaultModelBudgetBytes,
		pending:     make(map[string]pendingModelItem),
		hot:         NewByteLRU[string](8 * MiB),
		decoded:     NewByteLRU[*decodedBlock](16 * MiB),
		quota:       &QuotaGate{},
	}
	if err := s.runMigrations(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) runMigrations() error {
	if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
		version    INTEGER PRIMARY KEY,
		applied_at INTEGER NOT NULL
	)`); err != nil {
		return err
	}
	entries, err := migrationFS.ReadDir("migrations")
	if err != nil {
		return err
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	for _, name := range names {
		var version int
		if _, err := fmt.Sscanf(name, "%04d_", &version); err != nil || version <= 0 {
			return fmt.Errorf("invalid migration filename: %s", name)
		}
		var exists int
		err := s.db.QueryRow(`SELECT 1 FROM schema_migrations WHERE version = ?`, version).Scan(&exists)
		if err == nil {
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		sqlBytes, err := migrationFS.ReadFile("migrations/" + name)
		if err != nil {
			return err
		}
		tx, err := s.db.Begin()
		if err != nil {
			return err
		}
		if _, err := tx.Exec(string(sqlBytes)); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("migration %s failed: %w", name, err)
		}
		if _, err := tx.Exec(`INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)`, version, time.Now().UnixMilli()); err != nil {
			_ = tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) SetBudgetBytes(budget int64) {
	if budget < 32*MiB {
		budget = 32 * MiB
	}
	s.mu.Lock()
	s.budgetBytes = budget
	s.mu.Unlock()
	_ = s.TrimModelCache(0)
}

func (s *Store) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	if s.flushTimer != nil {
		s.flushTimer.Stop()
		s.flushTimer = nil
	}
	s.mu.Unlock()
	_ = s.Flush()
	return s.db.Close()
}

func dedupStrings(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, v := range in {
		if seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	return out
}

func deleteUnreferencedBlockTx(tx *sql.Tx, decoded *ByteLRU[*decodedBlock], blockID string) {
	if blockID == "" {
		return
	}
	res, err := tx.Exec(`
		DELETE FROM blocks
		WHERE id = ?
		  AND NOT EXISTS (SELECT 1 FROM model_cache WHERE block_id = ?)
		  AND NOT EXISTS (SELECT 1 FROM pack_rows WHERE block_id = ?)
		  AND NOT EXISTS (SELECT 1 FROM revisions WHERE block_id = ?)`,
		blockID, blockID, blockID, blockID,
	)
	if err == nil {
		if n, _ := res.RowsAffected(); n > 0 && decoded != nil {
			decoded.Delete(blockID)
		}
	}
}
