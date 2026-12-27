package store

import (
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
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
	Scopes         []string
	ItemScopes     [][]string
	PreferredScope string
	FallbackScope  string
	FallbackAny    bool
	DictionaryOnly bool
	MinCacheTier   string // "" allows all tiers; CacheTierCloud excludes local model scopes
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
	baseKey      []byte
	normKey      []byte
	normHex      string
	tplKey       []byte
	tplHex       string
	transTpl     string
	trust        TemplateSourceTrust
	normCompound string
	tplCompound  string
	entry        ModelCacheEntry
	bytes        int64
}

type pendingNormItem struct {
	ownerCompound string
	entry         ModelCacheEntry
}

type pendingTplItem struct {
	ownerCompound string
	entry         ModelCacheEntry
	transTpl      string
	trust         TemplateSourceTrust
}

type blockFlight struct {
	done chan struct{}
	blk  *decodedBlock
}

type Store struct {
	db        *sql.DB
	readDB    *sql.DB
	path      string
	validator ValidatorFunc

	flushMu          sync.Mutex
	mu               sync.RWMutex
	budgetBytes      int64
	pending          map[string]pendingModelItem
	pendingNorm      map[string]pendingNormItem
	pendingNormByKey map[string]map[string]pendingNormItem
	pendingTpl       map[string]pendingTplItem
	pendingTplByKey  map[string]map[string]pendingTplItem
	pendingBytes     int64
	droppedPending   int64
	flushTimer       *time.Timer
	writeError       string
	closed           bool
	lookups          int64
	hits             int64
	useSeq           int64
	dirtyUsed        map[string]int64
	cacheStats       map[string]*scopeCounter
	statsSince       time.Time
	flushInterval    time.Duration
	dbWrites         atomic.Int64
	modelBytes       atomic.Int64
	hasRevisions     atomic.Bool

	flushCh       chan struct{}
	stopCh        chan struct{}
	flushLoopDone chan struct{}

	blockFlightMu sync.Mutex
	blockFlights  map[string]*blockFlight

	enabledPacksCache atomic.Pointer[[]packState]

	usageFlushMu     sync.Mutex
	usageMu          sync.Mutex
	usagePending     map[usageDeltaKey]usageDelta
	usageDirty       bool
	usageLastCleanup string
	usageNow         func() time.Time
	usageChanged     atomic.Pointer[func()]

	hot     *ByteLRU[hotCacheEntry]
	decoded *ByteLRU[*decodedBlock]
}

func Open(dbPath string, validator ValidatorFunc) (*Store, error) {
	if validator == nil {
		validator = func(_, t string) bool { return strings.TrimSpace(t) != "" }
	}
	isMemory := dbPath == ":memory:" || strings.Contains(strings.ToLower(dbPath), "mode=memory")
	absPath := dbPath
	var err error
	if !isMemory {
		absPath, err = filepath.Abs(dbPath)
		if err != nil {
			return nil, err
		}
	}
	dsn := absPath + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-16384)"
	if isMemory && strings.Contains(absPath, "?") {
		dsn = absPath + "&_pragma=busy_timeout(5000)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-16384)"
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	s := &Store{
		db:               db,
		readDB:           db,
		path:             absPath,
		validator:        validator,
		budgetBytes:      DefaultModelBudgetBytes,
		pending:          make(map[string]pendingModelItem),
		pendingNorm:      make(map[string]pendingNormItem),
		pendingNormByKey: make(map[string]map[string]pendingNormItem),
		pendingTpl:       make(map[string]pendingTplItem),
		pendingTplByKey:  make(map[string]map[string]pendingTplItem),
		dirtyUsed:        make(map[string]int64),
		cacheStats:       make(map[string]*scopeCounter),
		statsSince:       time.Now().UTC(),
		flushInterval:    15 * time.Second,
		flushCh:          make(chan struct{}, 1),
		stopCh:           make(chan struct{}),
		flushLoopDone:    make(chan struct{}),
		blockFlights:     make(map[string]*blockFlight),
		usagePending:     make(map[usageDeltaKey]usageDelta),
		hot:              NewByteLRU[hotCacheEntry](8 * MiB),
		decoded:          NewByteLRU[*decodedBlock](16 * MiB),
	}
	if err := s.runMigrations(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if !isMemory {
		readDSN := absPath + "?_pragma=busy_timeout(5000)&_pragma=query_only(1)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-16384)"
		readDB, rErr := sql.Open("sqlite", readDSN)
		if rErr != nil {
			_ = db.Close()
			return nil, rErr
		}
		maxRead := min(4, max(2, runtime.NumCPU()))
		readDB.SetMaxOpenConns(maxRead)
		readDB.SetMaxIdleConns(maxRead)
		if pErr := readDB.Ping(); pErr != nil {
			_ = readDB.Close()
			_ = db.Close()
			return nil, pErr
		}
		s.readDB = readDB
	}
	var maxUseSeq int64
	_ = db.QueryRow(`SELECT COALESCE(MAX(used_seq), 0) FROM model_blocks`).Scan(&maxUseSeq)
	s.useSeq = maxUseSeq
	var initModelBytes int64
	_ = db.QueryRow(`SELECT COALESCE(SUM(bytes), 0) FROM model_blocks`).Scan(&initModelBytes)
	s.modelBytes.Store(initModelBytes)
	var revExists int
	_ = db.QueryRow(`SELECT EXISTS(SELECT 1 FROM revisions)`).Scan(&revExists)
	s.hasRevisions.Store(revExists != 0)
	go s.flushLoop()
	return s, nil
}

func (s *Store) addModelBytes(delta int64) {
	if delta == 0 {
		return
	}
	if s.modelBytes.Add(delta) < 0 {
		s.modelBytes.Store(0)
	}
}

func (s *Store) triggerAsyncFlush() {
	select {
	case s.flushCh <- struct{}{}:
	default:
	}
}

func (s *Store) flushLoop() {
	defer close(s.flushLoopDone)
	usageTick := time.NewTicker(5 * time.Second)
	defer usageTick.Stop()
	for {
		select {
		case <-s.stopCh:
			return
		case <-s.flushCh:
			_ = s.Flush()
		case <-usageTick.C:
			_ = s.flushUsage()
		}
	}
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
	stopCh := s.stopCh
	doneCh := s.flushLoopDone
	s.mu.Unlock()
	if stopCh != nil {
		close(stopCh)
	}
	if doneCh != nil {
		<-doneCh
	}
	_ = s.Flush()
	var readErr error
	if s.readDB != nil && s.readDB != s.db {
		readErr = s.readDB.Close()
	}
	writeErr := s.db.Close()
	if writeErr != nil {
		return writeErr
	}
	return readErr
}
