package store

import (
	"context"
	"database/sql"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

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

func (s *Store) readBlockRecord(blockID string, slot int) (*BlockRecord, bool) {
	if blockID == "" || slot < 0 {
		return nil, false
	}
	if blk, ok := s.decoded.Get(blockID); ok {
		return blk.readSlot(slot)
	}
	s.blockFlightMu.Lock()
	if blk, ok := s.decoded.Get(blockID); ok {
		s.blockFlightMu.Unlock()
		return blk.readSlot(slot)
	}
	if f, inFlight := s.blockFlights[blockID]; inFlight {
		s.blockFlightMu.Unlock()
		<-f.done
		if f.blk == nil {
			return nil, false
		}
		return f.blk.readSlot(slot)
	}
	f := &blockFlight{done: make(chan struct{})}
	if s.blockFlights == nil {
		s.blockFlights = make(map[string]*blockFlight)
	}
	s.blockFlights[blockID] = f
	s.blockFlightMu.Unlock()

	defer func() {
		s.blockFlightMu.Lock()
		delete(s.blockFlights, blockID)
		close(f.done)
		s.blockFlightMu.Unlock()
	}()

	var codec int
	var rawBytes int64
	var data []byte
	err := s.readDB.QueryRow(`SELECT codec, raw_bytes, data FROM blocks WHERE id = ?`, blockID).Scan(&codec, &rawBytes, &data)
	if err != nil {
		return nil, false
	}
	raw, err := decompressBlock(data, codec, max(rawBytes+1024, 8*MiB))
	if err != nil {
		return nil, false
	}
	blk := parseDecodedBlock(raw)
	f.blk = blk
	s.decoded.Set(blockID, blk, blk.estimatedBytes())
	return blk.readSlot(slot)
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

const lookupBatchChunkSize = 500
const lookupScopeChunkSize = 50

func glossarySuffixGroupKey(required map[string]bool) string {
	if len(required) == 0 {
		return ""
	}
	sufs := make([]string, 0, len(required))
	for suf := range required {
		sufs = append(sufs, suf)
	}
	sort.Strings(sufs)
	return strings.Join(sufs, ",")
}

func makePlaceholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.TrimRight(strings.Repeat("?,", n), ",")
}

func (s *Store) LookupBatch(_ context.Context, items []LookupItem, opts LookupOptions) (LookupResult, error) {
	if len(items) == 0 {
		return LookupResult{Translations: []*string{}, Sources: []string{}}, nil
	}
	enabledPacks, err := s.enabledPacks()
	if err != nil {
		return LookupResult{}, err
	}

	var baseScopes []string
	if len(opts.Scopes) > 0 {
		for _, sc := range opts.Scopes {
			if t := strings.TrimSpace(sc); t != "" {
				baseScopes = append(baseScopes, t)
			}
		}
		baseScopes = dedupStrings(baseScopes)
	} else {
		if strings.TrimSpace(opts.PreferredScope) != "" {
			baseScopes = append(baseScopes, strings.TrimSpace(opts.PreferredScope))
		}
		if strings.TrimSpace(opts.FallbackScope) != "" && opts.FallbackScope != opts.PreferredScope {
			baseScopes = append(baseScopes, strings.TrimSpace(opts.FallbackScope))
		}
	}

	cloudOnly := strings.TrimSpace(opts.MinCacheTier) == CacheTierCloud

	type lookupMeta struct {
		item                LookupItem
		normSrcLang         string
		normTgtLang         string
		inferredLang        string
		candidateLangs      []string
		domain              string
		candidateDomains    []string
		itemScopes          []string
		reqGlossarySuffixes map[string]bool
		sufGroupKey         string
		revKeys             [][]byte
		revHexes            []string
		baseKeys            [][]byte
		baseHexes           []string
		normKeys            [][]byte
		normHexes           []string
		tpl                 string
		tplVals             []slotVal
		tplKeys             [][]byte
		tplHexes            []string
		resolved            string
		resolvedSource      string
	}

	checkRevs := s.hasRevisions.Load()
	metas := make([]lookupMeta, len(items))
	for idx, item := range items {
		normSrcLang := NormalizeLang(item.SourceLang)
		normTgtLang := NormalizeLang(item.TargetLang)
		if normTgtLang == "auto" || normTgtLang == "*" {
			normTgtLang = "zh-CN"
		}
		inferredLang := normSrcLang
		if normSrcLang == "auto" {
			inferredLang = InferScriptLang(item.Source)
		}
		candidateLangs := []string{normSrcLang}
		if inferredLang != normSrcLang && inferredLang != "auto" {
			candidateLangs = append(candidateLangs, inferredLang)
		}
		if normSrcLang != "auto" {
			candidateLangs = append(candidateLangs, "auto")
		}
		candidateLangs = dedupStrings(candidateLangs)

		domain := strings.TrimSpace(item.Domain)
		candidateDomains := []string{domain}
		if domain != "*" {
			candidateDomains = append(candidateDomains, "*")
		}
		if domain != "" {
			candidateDomains = append(candidateDomains, "")
		}
		candidateDomains = dedupStrings(candidateDomains)

		itemScopes := baseScopes
		if idx < len(opts.ItemScopes) && len(opts.ItemScopes[idx]) > 0 {
			itemScopes = opts.ItemScopes[idx]
		}
		reqSufs := requiredGlossarySuffixes(itemScopes, cloudOnly)

		var revKeys [][]byte
		var revHexes []string
		if checkRevs {
			revCount := len(candidateDomains) * len(candidateLangs)
			revKeys = make([][]byte, 0, revCount)
			revHexes = make([]string, 0, revCount)
			for _, dom := range candidateDomains {
				for _, sl := range candidateLangs {
					rk := DictKey(item.Source, sl, normTgtLang, dom)
					revKeys = append(revKeys, rk)
					revHexes = append(revHexes, hex.EncodeToString(rk))
				}
			}
		}

		metas[idx] = lookupMeta{
			item:                item,
			normSrcLang:         normSrcLang,
			normTgtLang:         normTgtLang,
			inferredLang:        inferredLang,
			candidateLangs:      candidateLangs,
			domain:              domain,
			candidateDomains:    candidateDomains,
			itemScopes:          itemScopes,
			reqGlossarySuffixes: reqSufs,
			sufGroupKey:         glossarySuffixGroupKey(reqSufs),
			revKeys:             revKeys,
			revHexes:            revHexes,
		}
	}

	// Stage 1: User revisions (batched IN query, latest revision per key).
	if checkRevs {
		type revRow struct {
			blockID  string
			slot     int
			revision int
		}
		uniqueRevKeys := make([][]byte, 0, len(metas)*2)
		seenRevHex := make(map[string]struct{}, len(metas)*2)
		for i := range metas {
			for j, rh := range metas[i].revHexes {
				if _, ok := seenRevHex[rh]; !ok {
					seenRevHex[rh] = struct{}{}
					uniqueRevKeys = append(uniqueRevKeys, metas[i].revKeys[j])
				}
			}
		}
		revMap := make(map[string]revRow)
		for start := 0; start < len(uniqueRevKeys); start += lookupBatchChunkSize {
			end := min(start+lookupBatchChunkSize, len(uniqueRevKeys))
			chunk := uniqueRevKeys[start:end]
			args := make([]any, len(chunk))
			for i, k := range chunk {
				args[i] = k
			}
			q := `SELECT k, block_id, slot, revision FROM revisions WHERE k IN (` + makePlaceholders(len(chunk)) + `) ORDER BY k ASC, revision DESC`
			rows, qErr := s.readDB.Query(q, args...)
			if qErr != nil {
				continue
			}
			for rows.Next() {
				var k []byte
				var r revRow
				if rows.Scan(&k, &r.blockID, &r.slot, &r.revision) == nil {
					kh := hex.EncodeToString(k)
					if prev, exists := revMap[kh]; !exists || r.revision > prev.revision {
						revMap[kh] = r
					}
				}
			}
			_ = rows.Close()
		}
		for i := range metas {
			for _, rh := range metas[i].revHexes {
				if r, ok := revMap[rh]; ok {
					if rec, ok := s.readBlockRecord(r.blockID, r.slot); ok && s.validator(metas[i].item.Source, rec.Translation) {
						metas[i].resolved = rec.Translation
						metas[i].resolvedSource = "user"
						break
					}
				}
			}
		}
	}

	// Stage 2: Enabled dictionary packs (only when enabled packs exist).
	if len(enabledPacks) > 0 {
		type packRow struct {
			blockID sql.NullString
			slot    sql.NullInt64
			deleted int
			vfrom   int
		}
		for _, p := range enabledPacks {
			normPackSrc := NormalizeLang(p.SourceLang)
			normPackTgt := NormalizeLang(p.TargetLang)
			var matchIdx []int
			var matchKeyHex []string
			uniquePackKeys := make([][]byte, 0)
			seenPackHex := make(map[string]struct{})
			for i := range metas {
				if metas[i].resolved != "" {
					continue
				}
				langOK := normPackSrc == "*" || normPackSrc == metas[i].normSrcLang || (metas[i].normSrcLang == "auto" && normPackSrc == metas[i].inferredLang)
				if !langOK || normPackTgt != metas[i].normTgtLang {
					continue
				}
				if p.Domain != "*" && p.Domain != metas[i].domain {
					continue
				}
				pk := DictKey(metas[i].item.Source, p.SourceLang, p.TargetLang, p.Domain)
				pkh := hex.EncodeToString(pk)
				matchIdx = append(matchIdx, i)
				matchKeyHex = append(matchKeyHex, pkh)
				if _, ok := seenPackHex[pkh]; !ok {
					seenPackHex[pkh] = struct{}{}
					uniquePackKeys = append(uniquePackKeys, pk)
				}
			}
			if len(uniquePackKeys) == 0 {
				continue
			}
			packMap := make(map[string]packRow, len(uniquePackKeys))
			for start := 0; start < len(uniquePackKeys); start += lookupBatchChunkSize {
				end := min(start+lookupBatchChunkSize, len(uniquePackKeys))
				chunk := uniquePackKeys[start:end]
				args := make([]any, 0, len(chunk)+4)
				args = append(args, p.ID)
				for _, k := range chunk {
					args = append(args, k)
				}
				args = append(args, p.Root, p.Active, p.Active)
				q := `SELECT k, block_id, slot, deleted, vfrom FROM pack_rows WHERE pack = ? AND k IN (` + makePlaceholders(len(chunk)) + `) AND vfrom >= ? AND vfrom <= ? AND (vto IS NULL OR vto > ?) ORDER BY k ASC, vfrom DESC`
				rows, qErr := s.readDB.Query(q, args...)
				if qErr != nil {
					continue
				}
				for rows.Next() {
					var k []byte
					var pr packRow
					if rows.Scan(&k, &pr.blockID, &pr.slot, &pr.deleted, &pr.vfrom) == nil {
						kh := hex.EncodeToString(k)
						if prev, exists := packMap[kh]; !exists || pr.vfrom > prev.vfrom {
							packMap[kh] = pr
						}
					}
				}
				_ = rows.Close()
			}
			for mi, idx := range matchIdx {
				if metas[idx].resolved != "" {
					continue
				}
				if pr, ok := packMap[matchKeyHex[mi]]; ok && pr.deleted == 0 && pr.blockID.Valid && pr.slot.Valid {
					if rec, ok := s.readBlockRecord(pr.blockID.String, int(pr.slot.Int64)); ok && s.validator(metas[idx].item.Source, rec.Translation) {
						metas[idx].resolved = rec.Translation
						metas[idx].resolvedSource = "pack:" + p.ID
					}
				}
			}
		}
	}

	// Deferred stats & block hit updates flushed in a single lock acquisition at the end.
	type statEvent struct {
		scope string
		hit   bool
	}
	var hitBlocks []string
	var statEvents []statEvent

	// Stage 3: Cross-site model cache.
	if !opts.DictionaryOnly {
		// 3a. Exact scope match (hot -> pending -> batched DB).
		hotHits := make(map[string]hotCacheEntry)
		pendNeeded := make([]string, 0)
		seenPendNeed := make(map[string]struct{})
		itemsNeedModel := make([]int, 0, len(metas))
		for i := range metas {
			if metas[i].resolved != "" || (len(metas[i].itemScopes) == 0 && !opts.FallbackAny) {
				continue
			}
			itemsNeedModel = append(itemsNeedModel, i)
			baseKeys := make([][]byte, len(metas[i].candidateLangs))
			baseHexes := make([]string, len(metas[i].candidateLangs))
			for j, sl := range metas[i].candidateLangs {
				bk := ModelBaseKey(metas[i].item.Source, sl, metas[i].normTgtLang)
				baseKeys[j] = bk
				baseHexes[j] = hex.EncodeToString(bk)
			}
			metas[i].baseKeys = baseKeys
			metas[i].baseHexes = baseHexes

			for _, sc := range metas[i].itemScopes {
				if cloudOnly && isLocalScope(sc) {
					continue
				}
				for _, bh := range baseHexes {
					ck := bh + "|" + sc
					if hv, ok := s.hot.Get(ck); ok {
						hotHits[ck] = hv
					}
					if _, seen := seenPendNeed[ck]; !seen {
						seenPendNeed[ck] = struct{}{}
						pendNeeded = append(pendNeeded, ck)
					}
				}
			}
		}

		// Snapshot all needed pending exact entries in one RLock.
		pendExact := make(map[string]pendingModelItem)
		if len(pendNeeded) > 0 {
			s.mu.RLock()
			for _, ck := range pendNeeded {
				if p, ok := s.pending[ck]; ok {
					pendExact[ck] = p
				}
			}
			s.mu.RUnlock()
		}

		// Check if any item can still require DB lookup for exact scope or FallbackAny match.
		// An item can skip DB only if its very first non-skipped scope hits in hot or pending.
		exactDBKeysMap := make(map[string][]byte)
		for _, i := range itemsNeedModel {
			firstScopeMemHit := false
			for _, sc := range metas[i].itemScopes {
				if cloudOnly && isLocalScope(sc) {
					continue
				}
				for _, bh := range metas[i].baseHexes {
					ck := bh + "|" + sc
					if hv, ok := hotHits[ck]; ok && s.validator(metas[i].item.Source, hv.value) {
						firstScopeMemHit = true
						break
					}
					if p, ok := pendExact[ck]; ok && (!cloudOnly || p.entry.Channel != "local") && s.validator(metas[i].item.Source, p.entry.Translation) {
						firstScopeMemHit = true
						break
					}
				}
				break // only guaranteed DB-free if the FIRST non-skipped scope hits in memory
			}
			if firstScopeMemHit {
				continue
			}
			if len(metas[i].itemScopes) == 0 && !opts.FallbackAny {
				continue
			}
			for j, bh := range metas[i].baseHexes {
				if _, exists := exactDBKeysMap[bh]; !exists {
					exactDBKeysMap[bh] = metas[i].baseKeys[j]
				}
			}
		}

		type exactDBRow struct {
			scope   string
			channel string
			blockID string
			slot    int
		}
		exactDBMap := make(map[string]exactDBRow)
		var fbMap map[string][]exactDBRow
		if opts.FallbackAny {
			fbMap = make(map[string][]exactDBRow)
		}
		if len(exactDBKeysMap) > 0 {
			dbKeys := make([][]byte, 0, len(exactDBKeysMap))
			for _, k := range exactDBKeysMap {
				dbKeys = append(dbKeys, k)
			}
			for ks := 0; ks < len(dbKeys); ks += lookupBatchChunkSize {
				ke := min(ks+lookupBatchChunkSize, len(dbKeys))
				kChunk := dbKeys[ks:ke]
				args := make([]any, len(kChunk))
				for i, k := range kChunk {
					args[i] = k
				}
				q := `SELECT base_k, scope, channel, block_id, slot FROM model_cache WHERE base_k IN (` + makePlaceholders(len(kChunk)) + `) ORDER BY base_k ASC, created_at DESC`
				rows, qErr := s.readDB.Query(q, args...)
				if qErr != nil {
					continue
				}
				for rows.Next() {
					var bk []byte
					var r exactDBRow
					if rows.Scan(&bk, &r.scope, &r.channel, &r.blockID, &r.slot) == nil {
						bh := hex.EncodeToString(bk)
						exactDBMap[bh+"|"+r.scope] = r
						if opts.FallbackAny {
							fbMap[bh] = append(fbMap[bh], r)
						}
					}
				}
				_ = rows.Close()
			}
		}

		// Resolve exact scope matches in exact priority order (preserving recordScopeStat semantics).
		for _, i := range itemsNeedModel {
			if len(metas[i].itemScopes) == 0 {
				continue
			}
		exactResolveLoop:
			for _, sc := range metas[i].itemScopes {
				if cloudOnly && isLocalScope(sc) {
					continue
				}
				scopeMatched := false
				for _, bh := range metas[i].baseHexes {
					ck := bh + "|" + sc
					if hv, ok := hotHits[ck]; ok {
						if s.validator(metas[i].item.Source, hv.value) {
							metas[i].resolved = hv.value
							if isLocalScope(sc) {
								metas[i].resolvedSource = "local-cache"
							} else {
								metas[i].resolvedSource = "cloud-cache"
							}
							if hv.blockID != "" {
								hitBlocks = append(hitBlocks, hv.blockID)
							}
							scopeMatched = true
							statEvents = append(statEvents, statEvent{scope: sc, hit: true})
							break exactResolveLoop
						}
						s.hot.Delete(ck)
					}
					if p, ok := pendExact[ck]; ok && (!cloudOnly || p.entry.Channel != "local") && s.validator(metas[i].item.Source, p.entry.Translation) {
						metas[i].resolved = p.entry.Translation
						if p.entry.Channel == "local" {
							metas[i].resolvedSource = "local-cache"
						} else {
							metas[i].resolvedSource = "cloud-cache"
						}
						s.hot.Set(ck, hotCacheEntry{value: metas[i].resolved}, int64(len(metas[i].item.Source)+len(metas[i].resolved))+128)
						scopeMatched = true
						statEvents = append(statEvents, statEvent{scope: sc, hit: true})
						break exactResolveLoop
					}
					if r, ok := exactDBMap[ck]; ok && (!cloudOnly || (r.channel != "local" && !isLocalScope(sc))) {
						if rec, ok := s.readBlockRecord(r.blockID, r.slot); ok && s.validator(metas[i].item.Source, rec.Translation) {
							metas[i].resolved = rec.Translation
							if r.channel == "local" {
								metas[i].resolvedSource = "local-cache"
							} else {
								metas[i].resolvedSource = "cloud-cache"
							}
							hitBlocks = append(hitBlocks, r.blockID)
							s.hot.Set(ck, hotCacheEntry{value: metas[i].resolved, blockID: r.blockID}, int64(len(metas[i].item.Source)+len(metas[i].resolved))+128)
							scopeMatched = true
							statEvents = append(statEvents, statEvent{scope: sc, hit: true})
							break exactResolveLoop
						}
					}
				}
				if !scopeMatched {
					statEvents = append(statEvents, statEvent{scope: sc, hit: false})
				}
			}
		}

		// 3a-fb. FallbackAny on model_cache (reuses single-pass rows ordered by created_at DESC).
		if opts.FallbackAny && len(fbMap) > 0 {
			for _, i := range itemsNeedModel {
				if metas[i].resolved != "" {
					continue
				}
				reqSufs := metas[i].reqGlossarySuffixes
			fbResolveLoop:
				for _, bh := range metas[i].baseHexes {
					for _, c := range fbMap[bh] {
						if cloudOnly && (c.channel == "local" || isLocalScope(c.scope)) {
							continue
						}
						if !matchGlossaryFallbackScope(c.scope, reqSufs) {
							continue
						}
						if rec, ok := s.readBlockRecord(c.blockID, c.slot); ok && s.validator(metas[i].item.Source, rec.Translation) {
							metas[i].resolved = rec.Translation
							metas[i].resolvedSource = "cache_fallback"
							hitBlocks = append(hitBlocks, c.blockID)
							statEvents = append(statEvents, statEvent{scope: c.scope, hit: true})
							break fbResolveLoop
						}
					}
				}
			}
		}

		// 3b. Normalized match (pendingNorm -> batched DB -> FallbackAny pendingNormByKey -> batched FallbackAny DB).
		normItems := make([]int, 0)
		normPendNeeded := make([]string, 0)
		seenNormPend := make(map[string]struct{})
		for _, i := range itemsNeedModel {
			if metas[i].resolved != "" {
				continue
			}
			normKeys := make([][]byte, 0, len(metas[i].candidateLangs))
			normHexes := make([]string, 0, len(metas[i].candidateLangs))
			for _, sl := range metas[i].candidateLangs {
				if nk := ModelNormKey(metas[i].item.Source, sl, metas[i].normTgtLang); nk != nil {
					normKeys = append(normKeys, nk)
					normHexes = append(normHexes, hex.EncodeToString(nk))
				}
			}
			if len(normKeys) == 0 {
				continue
			}
			metas[i].normKeys = normKeys
			metas[i].normHexes = normHexes
			normItems = append(normItems, i)
			for _, sc := range metas[i].itemScopes {
				if cloudOnly && isLocalScope(sc) {
					continue
				}
				for _, nh := range normHexes {
					nck := nh + "|" + sc
					if _, seen := seenNormPend[nck]; !seen {
						seenNormPend[nck] = struct{}{}
						normPendNeeded = append(normPendNeeded, nck)
					}
				}
			}
		}

		if len(normItems) > 0 {
			pendNormExact := make(map[string]pendingNormItem)
			if len(normPendNeeded) > 0 {
				s.mu.RLock()
				for _, nck := range normPendNeeded {
					if pn, ok := s.pendingNorm[nck]; ok {
						pendNormExact[nck] = pn
					}
				}
				s.mu.RUnlock()
			}

			normDBKeysMap := make(map[string][]byte)
			for _, i := range normItems {
				firstMemHit := false
				for _, sc := range metas[i].itemScopes {
					if cloudOnly && isLocalScope(sc) {
						continue
					}
					for _, nh := range metas[i].normHexes {
						if pn, ok := pendNormExact[nh+"|"+sc]; ok && (!cloudOnly || (pn.entry.Channel != "local" && !isLocalScope(sc))) && s.validator(metas[i].item.Source, pn.entry.Translation) {
							firstMemHit = true
							break
						}
					}
					break
				}
				if firstMemHit {
					continue
				}
				if len(metas[i].itemScopes) == 0 && !opts.FallbackAny {
					continue
				}
				for j, nh := range metas[i].normHexes {
					if _, exists := normDBKeysMap[nh]; !exists {
						normDBKeysMap[nh] = metas[i].normKeys[j]
					}
				}
			}

			type normDBRow struct {
				scope   string
				channel string
				blockID string
				slot    int
			}
			normDBMap := make(map[string]normDBRow)
			var normFbMap map[string][]normDBRow
			if opts.FallbackAny {
				normFbMap = make(map[string][]normDBRow)
			}
			if len(normDBKeysMap) > 0 {
				dbKeys := make([][]byte, 0, len(normDBKeysMap))
				for _, k := range normDBKeysMap {
					dbKeys = append(dbKeys, k)
				}
				for ks := 0; ks < len(dbKeys); ks += lookupBatchChunkSize {
					ke := min(ks+lookupBatchChunkSize, len(dbKeys))
					kChunk := dbKeys[ks:ke]
					args := make([]any, len(kChunk))
					for i, k := range kChunk {
						args[i] = k
					}
					q := `SELECT norm_k, scope, channel, block_id, slot FROM model_cache_norm WHERE norm_k IN (` + makePlaceholders(len(kChunk)) + `) ORDER BY norm_k ASC, created_at DESC`
					rows, qErr := s.readDB.Query(q, args...)
					if qErr != nil {
						continue
					}
					for rows.Next() {
						var nk []byte
						var r normDBRow
						if rows.Scan(&nk, &r.scope, &r.channel, &r.blockID, &r.slot) == nil {
							nh := hex.EncodeToString(nk)
							normDBMap[nh+"|"+r.scope] = r
							if opts.FallbackAny {
								normFbMap[nh] = append(normFbMap[nh], r)
							}
						}
					}
					_ = rows.Close()
				}
			}

			for _, i := range normItems {
			normResolveLoop:
				for _, sc := range metas[i].itemScopes {
					if cloudOnly && isLocalScope(sc) {
						continue
					}
					for _, nh := range metas[i].normHexes {
						nck := nh + "|" + sc
						if pn, ok := pendNormExact[nck]; ok && (!cloudOnly || (pn.entry.Channel != "local" && !isLocalScope(sc))) && s.validator(metas[i].item.Source, pn.entry.Translation) {
							metas[i].resolved = pn.entry.Translation
							if pn.entry.Channel == "local" {
								metas[i].resolvedSource = "local-cache"
							} else {
								metas[i].resolvedSource = "cloud-cache"
							}
							statEvents = append(statEvents, statEvent{scope: sc, hit: true})
							break normResolveLoop
						}
						if r, ok := normDBMap[nck]; ok && (!cloudOnly || (r.channel != "local" && !isLocalScope(sc))) {
							if rec, ok := s.readBlockRecord(r.blockID, r.slot); ok && s.validator(metas[i].item.Source, rec.Translation) {
								metas[i].resolved = rec.Translation
								if r.channel == "local" {
									metas[i].resolvedSource = "local-cache"
								} else {
									metas[i].resolvedSource = "cloud-cache"
								}
								hitBlocks = append(hitBlocks, r.blockID)
								statEvents = append(statEvents, statEvent{scope: sc, hit: true})
								break normResolveLoop
							}
						}
					}
				}
			}

			if opts.FallbackAny {
				// Snapshot pendingNormByKey once for all unresolved normItems.
				normFbPendHexes := make(map[string]struct{})
				var normFbIdxs []int
				for _, i := range normItems {
					if metas[i].resolved == "" {
						normFbIdxs = append(normFbIdxs, i)
						for _, nh := range metas[i].normHexes {
							normFbPendHexes[nh] = struct{}{}
						}
					}
				}
				if len(normFbPendHexes) > 0 {
					pendNormFbMap := make(map[string][]pendingNormItem)
					s.mu.RLock()
					for nh := range normFbPendHexes {
						if bucket := s.pendingNormByKey[nh]; len(bucket) > 0 {
							matched := make([]pendingNormItem, 0, len(bucket))
							for _, pn := range bucket {
								matched = append(matched, pn)
							}
							pendNormFbMap[nh] = matched
						}
					}
					s.mu.RUnlock()
					for _, i := range normFbIdxs {
					normPendFbLoop:
						for _, nh := range metas[i].normHexes {
							for _, pn := range pendNormFbMap[nh] {
								if cloudOnly && (pn.entry.Channel == "local" || isLocalScope(pn.entry.Scope)) {
									continue
								}
								if !matchGlossaryFallbackScope(pn.entry.Scope, metas[i].reqGlossarySuffixes) {
									continue
								}
								if s.validator(metas[i].item.Source, pn.entry.Translation) {
									metas[i].resolved = pn.entry.Translation
									metas[i].resolvedSource = "cache_fallback"
									statEvents = append(statEvents, statEvent{scope: pn.entry.Scope, hit: true})
									break normPendFbLoop
								}
							}
						}
					}
				}

				if len(normFbMap) > 0 {
					for _, i := range normFbIdxs {
						if metas[i].resolved != "" {
							continue
						}
						reqSufs := metas[i].reqGlossarySuffixes
					normFbResolveLoop:
						for _, nh := range metas[i].normHexes {
							for _, c := range normFbMap[nh] {
								if cloudOnly && (c.channel == "local" || isLocalScope(c.scope)) {
									continue
								}
								if !matchGlossaryFallbackScope(c.scope, reqSufs) {
									continue
								}
								if rec, ok := s.readBlockRecord(c.blockID, c.slot); ok && s.validator(metas[i].item.Source, rec.Translation) {
									metas[i].resolved = rec.Translation
									metas[i].resolvedSource = "cache_fallback"
									hitBlocks = append(hitBlocks, c.blockID)
									statEvents = append(statEvents, statEvent{scope: c.scope, hit: true})
									break normFbResolveLoop
								}
							}
						}
					}
				}
			}
		}

		// 3c. Trusted template match (enabled packs -> ordered trusted scopes -> optional fallback).
		var tplItems []int
		for i := range metas {
			if metas[i].resolved != "" {
				continue
			}
			if tpl, vals := templatize(metas[i].item.Source); len(vals) > 0 && hasProse(tpl) {
				metas[i].tpl = tpl
				metas[i].tplVals = vals
				tplItems = append(tplItems, i)
			}
		}
		if len(tplItems) > 0 {
			// Pack templates.
			if len(enabledPacks) > 0 {
				type tplPackRow struct {
					transTpl string
					trust    string
				}
				packScopes := make([]string, 0, len(enabledPacks))
				packKeysMap := make(map[string][]byte)
				itemPackKeys := make(map[[2]int]string)
				for _, i := range tplItems {
					for pi, p := range enabledPacks {
						normPackSrc := NormalizeLang(p.SourceLang)
						normPackTgt := NormalizeLang(p.TargetLang)
						langOK := normPackSrc == "*" || normPackSrc == metas[i].normSrcLang || (metas[i].normSrcLang == "auto" && normPackSrc == metas[i].inferredLang)
						if !langOK || normPackTgt != metas[i].normTgtLang {
							continue
						}
						if p.Domain != "*" && p.Domain != metas[i].domain {
							continue
						}
						tk := ModelTemplateKey(metas[i].tpl, p.SourceLang, p.TargetLang)
						if tk == nil {
							continue
						}
						th := hex.EncodeToString(tk)
						itemPackKeys[[2]int{i, pi}] = th
						if _, ok := packKeysMap[th]; !ok {
							packKeysMap[th] = tk
						}
					}
				}
				for _, p := range enabledPacks {
					packScopes = append(packScopes, "pack:"+p.ID)
				}
				packTplMap := make(map[string]tplPackRow)
				if len(packKeysMap) > 0 {
					dbKeys := make([][]byte, 0, len(packKeysMap))
					for _, k := range packKeysMap {
						dbKeys = append(dbKeys, k)
					}
					for ks := 0; ks < len(dbKeys); ks += lookupBatchChunkSize {
						ke := min(ks+lookupBatchChunkSize, len(dbKeys))
						kChunk := dbKeys[ks:ke]
						for ss := 0; ss < len(packScopes); ss += lookupScopeChunkSize {
							se := min(ss+lookupScopeChunkSize, len(packScopes))
							sChunk := packScopes[ss:se]
							args := make([]any, 0, len(kChunk)+len(sChunk))
							for _, k := range kChunk {
								args = append(args, k)
							}
							for _, sc := range sChunk {
								args = append(args, sc)
							}
							q := `SELECT tpl_k, scope, trans_tpl, trust FROM cache_templates WHERE tpl_k IN (` + makePlaceholders(len(kChunk)) + `) AND scope IN (` + makePlaceholders(len(sChunk)) + `)`
							rows, qErr := s.readDB.Query(q, args...)
							if qErr != nil {
								continue
							}
							for rows.Next() {
								var tk []byte
								var sc string
								var r tplPackRow
								if rows.Scan(&tk, &sc, &r.transTpl, &r.trust) == nil {
									packTplMap[hex.EncodeToString(tk)+"|"+sc] = r
								}
							}
							_ = rows.Close()
						}
					}
				}
				for _, i := range tplItems {
					for pi, p := range enabledPacks {
						th, ok := itemPackKeys[[2]int{i, pi}]
						if !ok {
							continue
						}
						if r, ok := packTplMap[th+"|pack:"+p.ID]; ok && r.trust != "" {
							if filled, ok := fillTemplate(r.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
								metas[i].resolved = filled
								metas[i].resolvedSource = SourceCacheTemplate
								break
							}
						}
					}
				}
			}

			// Scope & fallback templates.
			var scopeTplItems []int
			tplPendNeeded := make([]string, 0)
			seenTplPend := make(map[string]struct{})
			for _, i := range tplItems {
				if metas[i].resolved != "" || (len(metas[i].itemScopes) == 0 && !opts.FallbackAny) {
					continue
				}
				tplKeys := make([][]byte, 0, len(metas[i].candidateLangs))
				tplHexes := make([]string, 0, len(metas[i].candidateLangs))
				for _, sl := range metas[i].candidateLangs {
					if tk := ModelTemplateKey(metas[i].tpl, sl, metas[i].normTgtLang); tk != nil {
						tplKeys = append(tplKeys, tk)
						tplHexes = append(tplHexes, hex.EncodeToString(tk))
					}
				}
				if len(tplKeys) == 0 {
					continue
				}
				metas[i].tplKeys = tplKeys
				metas[i].tplHexes = tplHexes
				scopeTplItems = append(scopeTplItems, i)
				for _, sc := range metas[i].itemScopes {
					if isLocalScope(sc) {
						continue
					}
					for _, th := range tplHexes {
						tck := th + "|" + sc
						if _, seen := seenTplPend[tck]; !seen {
							seenTplPend[tck] = struct{}{}
							tplPendNeeded = append(tplPendNeeded, tck)
						}
					}
				}
			}

			if len(scopeTplItems) > 0 {
				pendTplExact := make(map[string]pendingTplItem)
				if len(tplPendNeeded) > 0 {
					s.mu.RLock()
					for _, tck := range tplPendNeeded {
						if pt, ok := s.pendingTpl[tck]; ok {
							pendTplExact[tck] = pt
						}
					}
					s.mu.RUnlock()
				}

				tplDBKeysMap := make(map[string][]byte)
				for _, i := range scopeTplItems {
					firstMemHit := false
					for _, sc := range metas[i].itemScopes {
						if isLocalScope(sc) {
							continue
						}
						for _, th := range metas[i].tplHexes {
							if pt, ok := pendTplExact[th+"|"+sc]; ok && pt.trust != TemplateTrustNone {
								if filled, ok := fillTemplate(pt.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
									firstMemHit = true
									break
								}
							}
						}
						break
					}
					if firstMemHit {
						continue
					}
					if len(metas[i].itemScopes) == 0 && !opts.FallbackAny {
						continue
					}
					for j, th := range metas[i].tplHexes {
						if _, exists := tplDBKeysMap[th]; !exists {
							tplDBKeysMap[th] = metas[i].tplKeys[j]
						}
					}
				}

				type tplDBRow struct {
					scope    string
					channel  string
					blockID  string
					transTpl string
					trust    string
				}
				tplDBMap := make(map[string]tplDBRow)
				var tplFbMap map[string][]tplDBRow
				if opts.FallbackAny {
					tplFbMap = make(map[string][]tplDBRow)
				}
				if len(tplDBKeysMap) > 0 {
					dbKeys := make([][]byte, 0, len(tplDBKeysMap))
					for _, k := range tplDBKeysMap {
						dbKeys = append(dbKeys, k)
					}
					for ks := 0; ks < len(dbKeys); ks += lookupBatchChunkSize {
						ke := min(ks+lookupBatchChunkSize, len(dbKeys))
						kChunk := dbKeys[ks:ke]
						args := make([]any, len(kChunk))
						for i, k := range kChunk {
							args[i] = k
						}
						q := `SELECT tpl_k, scope, channel, block_id, trans_tpl, trust FROM cache_templates WHERE tpl_k IN (` + makePlaceholders(len(kChunk)) + `) AND channel != 'local' ORDER BY tpl_k ASC, created_at DESC`
						rows, qErr := s.readDB.Query(q, args...)
						if qErr != nil {
							continue
						}
						for rows.Next() {
							var tk []byte
							var r tplDBRow
							if rows.Scan(&tk, &r.scope, &r.channel, &r.blockID, &r.transTpl, &r.trust) == nil {
								th := hex.EncodeToString(tk)
								tplDBMap[th+"|"+r.scope] = r
								if opts.FallbackAny && r.channel != "pack" && r.trust != "" {
									tplFbMap[th] = append(tplFbMap[th], r)
								}
							}
						}
						_ = rows.Close()
					}
				}

				for _, i := range scopeTplItems {
				tplScopeResolveLoop:
					for _, sc := range metas[i].itemScopes {
						if isLocalScope(sc) {
							continue
						}
						for _, th := range metas[i].tplHexes {
							tck := th + "|" + sc
							if pt, ok := pendTplExact[tck]; ok && pt.trust != TemplateTrustNone {
								if filled, ok := fillTemplate(pt.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
									metas[i].resolved = filled
									metas[i].resolvedSource = SourceCacheTemplate
									statEvents = append(statEvents, statEvent{scope: sc, hit: true})
									break tplScopeResolveLoop
								}
							}
							if r, ok := tplDBMap[tck]; ok && r.trust != "" {
								if filled, ok := fillTemplate(r.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
									metas[i].resolved = filled
									metas[i].resolvedSource = SourceCacheTemplate
									hitBlocks = append(hitBlocks, r.blockID)
									statEvents = append(statEvents, statEvent{scope: sc, hit: true})
									break tplScopeResolveLoop
								}
							}
						}
					}
				}

				if opts.FallbackAny {
					tplFbPendHexes := make(map[string]struct{})
					var tplFbIdxs []int
					for _, i := range scopeTplItems {
						if metas[i].resolved == "" {
							tplFbIdxs = append(tplFbIdxs, i)
							for _, th := range metas[i].tplHexes {
								tplFbPendHexes[th] = struct{}{}
							}
						}
					}
					if len(tplFbPendHexes) > 0 {
						pendTplFbMap := make(map[string][]pendingTplItem)
						s.mu.RLock()
						for th := range tplFbPendHexes {
							if bucket := s.pendingTplByKey[th]; len(bucket) > 0 {
								matched := make([]pendingTplItem, 0, len(bucket))
								for _, pt := range bucket {
									matched = append(matched, pt)
								}
								pendTplFbMap[th] = matched
							}
						}
						s.mu.RUnlock()
						for _, i := range tplFbIdxs {
						tplPendFbLoop:
							for _, th := range metas[i].tplHexes {
								for _, pt := range pendTplFbMap[th] {
									if pt.trust == TemplateTrustNone || pt.entry.Channel == "local" || isLocalScope(pt.entry.Scope) {
										continue
									}
									if !matchGlossaryFallbackScope(pt.entry.Scope, metas[i].reqGlossarySuffixes) {
										continue
									}
									if filled, ok := fillTemplate(pt.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
										metas[i].resolved = filled
										metas[i].resolvedSource = SourceCacheTemplate
										statEvents = append(statEvents, statEvent{scope: pt.entry.Scope, hit: true})
										break tplPendFbLoop
									}
								}
							}
						}
					}

					if len(tplFbMap) > 0 {
						for _, i := range tplFbIdxs {
							if metas[i].resolved != "" {
								continue
							}
							reqSufs := metas[i].reqGlossarySuffixes
						tplFbResolveLoop:
							for _, th := range metas[i].tplHexes {
								for _, c := range tplFbMap[th] {
									if c.trust == "" || isLocalScope(c.scope) {
										continue
									}
									if !matchGlossaryFallbackScope(c.scope, reqSufs) {
										continue
									}
									if filled, ok := fillTemplate(c.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
										metas[i].resolved = filled
										metas[i].resolvedSource = SourceCacheTemplate
										hitBlocks = append(hitBlocks, c.blockID)
										statEvents = append(statEvents, statEvent{scope: c.scope, hit: true})
										break tplFbResolveLoop
									}
								}
							}
						}
					}
				}
			}
		}
	}

	out := make([]*string, len(items))
	sources := make([]string, len(items))
	hits := 0
	for i := range metas {
		if metas[i].resolved != "" {
			val := metas[i].resolved
			out[i] = &val
			sources[i] = metas[i].resolvedSource
			hits++
		} else {
			sources[i] = "miss"
		}
	}

	s.mu.Lock()
	if len(hitBlocks) > 0 {
		if s.dirtyUsed == nil {
			s.dirtyUsed = make(map[string]int64)
		}
		for _, bid := range hitBlocks {
			if bid != "" {
				s.useSeq++
				s.dirtyUsed[bid] = s.useSeq
			}
		}
	}
	for _, ev := range statEvents {
		s.recordScopeStatLocked(ev.scope, ev.hit)
	}
	s.lookups += int64(len(items))
	s.hits += int64(hits)
	s.mu.Unlock()

	return LookupResult{
		Translations: out,
		Sources:      sources,
		Hits:         hits,
	}, nil
}

func (s *Store) SaveRevision(entry RevisionEntry) (int, bool, error) {
	source := NormalizeSource(entry.Source)
	translation := strings.TrimSpace(entry.Translation)
	if source == "" {
		return 0, false, errors.New("translation_input_empty")
	}
	if utf8.RuneCountInString(source) > 8000 {
		return 0, false, errors.New("translation_segment_too_long")
	}
	if !s.validator(source, translation) {
		return 0, false, errors.New("invalid_translation")
	}
	srcLang := NormalizeLang(entry.SourceLang)
	tgtLang := NormalizeLang(entry.TargetLang)
	if tgtLang == "auto" || tgtLang == "*" {
		tgtLang = "zh-CN"
	}
	domain := NormalizeDomain(entry.Domain)
	key := DictKey(source, srcLang, tgtLang, domain)

	var latestRev int
	var latestBlock string
	var latestSlot int
	err := s.readDB.QueryRow(`SELECT revision, block_id, slot FROM revisions WHERE k = ? ORDER BY revision DESC LIMIT 1`, key).Scan(&latestRev, &latestBlock, &latestSlot)
	if err == nil {
		if rec, ok := s.readBlockRecord(latestBlock, latestSlot); ok && rec.Translation == translation {
			return latestRev, true, nil
		}
	}

	raw, err := encodeBlockLines([]BlockRecord{{
		Source:      source,
		Translation: translation,
		SourceLang:  srcLang,
		TargetLang:  tgtLang,
		Domain:      domain,
	}})
	if err != nil {
		return 0, false, err
	}
	blockID := SHA256Hex(raw)
	codec, packed := compressBlock(raw)
	nextRev := latestRev + 1
	now := entry.CreatedAt
	if now <= 0 {
		now = time.Now().UnixMilli()
	}

	tx, err := s.db.Begin()
	if err != nil {
		return 0, false, err
	}
	if _, err := tx.Exec(`INSERT OR IGNORE INTO blocks(id, codec, raw_bytes, data) VALUES(?, ?, ?, ?)`, blockID, codec, len(raw), packed); err != nil {
		_ = tx.Rollback()
		return 0, false, err
	}
	if _, err := tx.Exec(
		`INSERT INTO revisions(k, revision, source_lang, target_lang, domain, block_id, slot, created_at, trace_id) VALUES(?, ?, ?, ?, ?, ?, 0, ?, ?)`,
		key, nextRev, srcLang, tgtLang, domain, blockID, now, entry.TraceID,
	); err != nil {
		_ = tx.Rollback()
		return 0, false, err
	}
	cutoff := nextRev - MaxRevisionHistory
	if cutoff > 0 {
		rows, qErr := tx.Query(`SELECT block_id FROM revisions WHERE k = ? AND revision <= ?`, key, cutoff)
		var oldBlocks []string
		if qErr == nil {
			for rows.Next() {
				var bid string
				if rows.Scan(&bid) == nil {
					oldBlocks = append(oldBlocks, bid)
				}
			}
			_ = rows.Close()
		}
		if _, err := tx.Exec(`DELETE FROM revisions WHERE k = ? AND revision <= ?`, key, cutoff); err != nil {
			_ = tx.Rollback()
			return 0, false, err
		}
		for _, bid := range oldBlocks {
			deleteUnreferencedBlockTx(tx, s.decoded, bid)
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, false, err
	}
	s.hasRevisions.Store(true)
	return nextRev, false, nil
}

func (s *Store) ListRevisions(limit int) ([]RevisionEntry, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	rows, err := s.readDB.Query(`
		SELECT r.k, r.revision, r.source_lang, r.target_lang, r.domain, r.block_id, r.slot, r.created_at, r.trace_id
		FROM revisions r
		INNER JOIN (
			SELECT k, MAX(revision) AS max_rev FROM revisions GROUP BY k
		) latest ON r.k = latest.k AND r.revision = latest.max_rev
		ORDER BY r.created_at DESC
		LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type rawRow struct {
		key       []byte
		revision  int
		srcLang   string
		tgtLang   string
		domain    string
		blockID   string
		slot      int
		createdAt int64
		traceID   string
	}
	var pendingRows []rawRow
	for rows.Next() {
		var item rawRow
		if err := rows.Scan(&item.key, &item.revision, &item.srcLang, &item.tgtLang, &item.domain, &item.blockID, &item.slot, &item.createdAt, &item.traceID); err == nil {
			pendingRows = append(pendingRows, item)
		}
	}
	_ = rows.Close()
	out := make([]RevisionEntry, 0, len(pendingRows))
	for _, r := range pendingRows {
		rec, ok := s.readBlockRecord(r.blockID, r.slot)
		if !ok {
			continue
		}
		out = append(out, RevisionEntry{
			KeyHex:      hex.EncodeToString(r.key),
			Source:      rec.Source,
			Translation: rec.Translation,
			SourceLang:  r.srcLang,
			TargetLang:  r.tgtLang,
			Domain:      r.domain,
			Revision:    r.revision,
			CreatedAt:   r.createdAt,
			TraceID:     r.traceID,
		})
	}
	return out, nil
}

func (s *Store) RevisionHistory(source, sourceLang, targetLang, domain string) ([]RevisionEntry, error) {
	srcLang := NormalizeLang(sourceLang)
	tgtLang := NormalizeLang(targetLang)
	if tgtLang == "auto" || tgtLang == "*" {
		tgtLang = "zh-CN"
	}
	dom := NormalizeDomain(domain)
	key := DictKey(source, srcLang, tgtLang, dom)
	rows, err := s.readDB.Query(`SELECT revision, block_id, slot, created_at, trace_id FROM revisions WHERE k = ? ORDER BY revision DESC LIMIT 20`, key)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type item struct {
		rev       int
		blockID   string
		slot      int
		createdAt int64
		traceID   string
	}
	var raw []item
	for rows.Next() {
		var it item
		if rows.Scan(&it.rev, &it.blockID, &it.slot, &it.createdAt, &it.traceID) == nil {
			raw = append(raw, it)
		}
	}
	_ = rows.Close()
	out := make([]RevisionEntry, 0, len(raw))
	for _, it := range raw {
		if rec, ok := s.readBlockRecord(it.blockID, it.slot); ok {
			out = append(out, RevisionEntry{
				KeyHex:      hex.EncodeToString(key),
				Source:      rec.Source,
				Translation: rec.Translation,
				SourceLang:  srcLang,
				TargetLang:  tgtLang,
				Domain:      dom,
				Revision:    it.rev,
				CreatedAt:   it.createdAt,
				TraceID:     it.traceID,
			})
		}
	}
	return out, nil
}

func (s *Store) DeleteRevision(keyHex string) error {
	key, err := hex.DecodeString(strings.TrimSpace(keyHex))
	if err != nil || len(key) != 32 {
		return errors.New("invalid_revision_key")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT DISTINCT block_id FROM revisions WHERE k = ?`, key)
	var blockIDs []string
	if err == nil {
		for rows.Next() {
			var bid string
			if rows.Scan(&bid) == nil {
				blockIDs = append(blockIDs, bid)
			}
		}
		_ = rows.Close()
	}
	if _, err := tx.Exec(`DELETE FROM revisions WHERE k = ?`, key); err != nil {
		_ = tx.Rollback()
		return err
	}
	for _, bid := range blockIDs {
		deleteUnreferencedBlockTx(tx, s.decoded, bid)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	var revExists int
	_ = s.readDB.QueryRow(`SELECT EXISTS(SELECT 1 FROM revisions)`).Scan(&revExists)
	s.hasRevisions.Store(revExists != 0)
	return nil
}

func (s *Store) ClearRevisions() error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT DISTINCT block_id FROM revisions`)
	var blockIDs []string
	if err == nil {
		for rows.Next() {
			var bid string
			if rows.Scan(&bid) == nil {
				blockIDs = append(blockIDs, bid)
			}
		}
		_ = rows.Close()
	}
	if _, err := tx.Exec(`DELETE FROM revisions`); err != nil {
		_ = tx.Rollback()
		return err
	}
	for _, bid := range blockIDs {
		deleteUnreferencedBlockTx(tx, s.decoded, bid)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.hasRevisions.Store(false)
	return nil
}

func (s *Store) setPendingNormLocked(normHex, nck string, item pendingNormItem) {
	if s.pendingNorm == nil {
		s.pendingNorm = make(map[string]pendingNormItem)
	}
	s.pendingNorm[nck] = item
	if normHex == "" {
		return
	}
	if s.pendingNormByKey == nil {
		s.pendingNormByKey = make(map[string]map[string]pendingNormItem)
	}
	bucket := s.pendingNormByKey[normHex]
	if bucket == nil {
		bucket = make(map[string]pendingNormItem)
		s.pendingNormByKey[normHex] = bucket
	}
	bucket[nck] = item
}

func (s *Store) deletePendingNormLocked(normHex, nck string) {
	delete(s.pendingNorm, nck)
	if normHex == "" || s.pendingNormByKey == nil {
		return
	}
	if bucket := s.pendingNormByKey[normHex]; bucket != nil {
		delete(bucket, nck)
		if len(bucket) == 0 {
			delete(s.pendingNormByKey, normHex)
		}
	}
}

func (s *Store) setPendingTplLocked(tplHex, tck string, item pendingTplItem) {
	if s.pendingTpl == nil {
		s.pendingTpl = make(map[string]pendingTplItem)
	}
	s.pendingTpl[tck] = item
	if tplHex == "" {
		return
	}
	if s.pendingTplByKey == nil {
		s.pendingTplByKey = make(map[string]map[string]pendingTplItem)
	}
	bucket := s.pendingTplByKey[tplHex]
	if bucket == nil {
		bucket = make(map[string]pendingTplItem)
		s.pendingTplByKey[tplHex] = bucket
	}
	bucket[tck] = item
}

func (s *Store) deletePendingTplLocked(tplHex, tck string) {
	delete(s.pendingTpl, tck)
	if tplHex == "" || s.pendingTplByKey == nil {
		return
	}
	if bucket := s.pendingTplByKey[tplHex]; bucket != nil {
		delete(bucket, tck)
		if len(bucket) == 0 {
			delete(s.pendingTplByKey, tplHex)
		}
	}
}

const MaxPendingBytes = 8 * MiB

func (s *Store) EnqueueModelCache(entries []ModelCacheEntry) error {
	needSyncFlush := false
	needAsyncFlush := false
	for _, raw := range entries {
		src := NormalizeSource(raw.Source)
		tr := strings.TrimSpace(raw.Translation)
		sc := strings.TrimSpace(raw.Scope)
		if src == "" || utf8.RuneCountInString(src) > 8000 || sc == "" || !s.validator(src, tr) {
			continue
		}
		channel := raw.Channel
		if channel != "local" && channel != "cloud" {
			if strings.HasPrefix(sc, "local:") {
				channel = "local"
			} else {
				channel = "cloud"
			}
		}
		srcLang := NormalizeLang(raw.SourceLang)
		tgtLang := NormalizeLang(raw.TargetLang)
		if tgtLang == "auto" || tgtLang == "*" {
			tgtLang = "zh-CN"
		}
		baseKey := ModelBaseKey(src, srcLang, tgtLang)
		compoundKey := hex.EncodeToString(baseKey) + "|" + sc
		normKey := ModelNormKey(src, srcLang, tgtLang)
		normHex := ""
		normCompound := ""
		if normKey != nil {
			normHex = hex.EncodeToString(normKey)
			normCompound = normHex + "|" + sc
		}
		var tplKey []byte
		var transTpl, tplHex, tplCompound string
		trust := TemplateTrustForModelEntry(channel, sc)
		if trust != TemplateTrustNone {
			if tpl, tt, ok := extractCacheTemplate(src, tr); ok {
				if tk := ModelTemplateKey(tpl, srcLang, tgtLang); tk != nil {
					tplKey = tk
					transTpl = tt
					tplHex = hex.EncodeToString(tk)
					tplCompound = tplHex + "|" + sc
				}
			}
		}
		itemBytes := int64(len(src)+len(tr)+len(sc)+len(transTpl)) + 128

		s.hot.Set(compoundKey, hotCacheEntry{value: tr}, int64(len(src)+len(tr))+128)

		entryCopy := ModelCacheEntry{
			Source:      src,
			Translation: tr,
			SourceLang:  srcLang,
			TargetLang:  tgtLang,
			Channel:     channel,
			Scope:       sc,
		}

		s.mu.Lock()
		prev, hasPrev := s.pending[compoundKey]
		if hasPrev && prev.entry.Translation == tr {
			s.mu.Unlock()
			continue
		}
		projected := s.pendingBytes + itemBytes
		if hasPrev {
			projected -= prev.bytes
		}
		if s.writeError != "" || projected > MaxPendingBytes {
			s.droppedPending++
			s.mu.Unlock()
			continue
		}
		if hasPrev {
			s.pendingBytes -= prev.bytes
			if prev.normCompound != "" {
				if cur, ok := s.pendingNorm[prev.normCompound]; ok && cur.ownerCompound == compoundKey {
					s.deletePendingNormLocked(prev.normHex, prev.normCompound)
				}
			}
			if prev.tplCompound != "" {
				if cur, ok := s.pendingTpl[prev.tplCompound]; ok && cur.ownerCompound == compoundKey {
					s.deletePendingTplLocked(prev.tplHex, prev.tplCompound)
				}
			}
		}
		s.pending[compoundKey] = pendingModelItem{
			baseKey:      baseKey,
			normKey:      normKey,
			normHex:      normHex,
			tplKey:       tplKey,
			tplHex:       tplHex,
			transTpl:     transTpl,
			trust:        trust,
			normCompound: normCompound,
			tplCompound:  tplCompound,
			entry:        entryCopy,
			bytes:        itemBytes,
		}
		if normCompound != "" {
			s.setPendingNormLocked(normHex, normCompound, pendingNormItem{
				ownerCompound: compoundKey,
				entry:         entryCopy,
			})
		}
		if tplCompound != "" {
			s.setPendingTplLocked(tplHex, tplCompound, pendingTplItem{
				ownerCompound: compoundKey,
				entry:         entryCopy,
				transTpl:      transTpl,
				trust:         trust,
			})
		}
		s.pendingBytes += itemBytes
		interval := s.flushInterval
		if interval <= 0 {
			interval = 15 * time.Second
		}
		if s.pendingBytes >= 24*MiB && s.writeError == "" {
			needSyncFlush = true
		} else if s.pendingBytes >= 4*MiB && s.writeError == "" {
			needAsyncFlush = true
		} else if s.flushTimer == nil && !s.closed && s.writeError == "" {
			s.flushTimer = time.AfterFunc(interval, s.triggerAsyncFlush)
		}
		s.mu.Unlock()
	}
	if needSyncFlush {
		return s.Flush()
	}
	if needAsyncFlush {
		s.triggerAsyncFlush()
	}
	return nil
}

func (s *Store) Flush() error {
	s.flushMu.Lock()
	modelErr := s.flushLocked()
	s.flushMu.Unlock()
	usageErr := s.flushUsage()
	if modelErr != nil {
		return modelErr
	}
	return usageErr
}

func (s *Store) flushLocked() error {
	s.mu.Lock()
	if s.flushTimer != nil {
		s.flushTimer.Stop()
		s.flushTimer = nil
	}
	if len(s.pending) == 0 {
		s.mu.Unlock()
		return nil
	}
	batch := make(map[string]pendingModelItem, len(s.pending))
	for k, v := range s.pending {
		batch[k] = v
	}
	s.mu.Unlock()

	byChannel := map[string][]struct {
		compound string
		item     pendingModelItem
	}{}
	for k, v := range batch {
		byChannel[v.entry.Channel] = append(byChannel[v.entry.Channel], struct {
			compound string
			item     pendingModelItem
		}{compound: k, item: v})
	}

	type sealedBlock struct {
		id       string
		channel  string
		codec    int
		rawBytes int
		data     []byte
		items    []struct {
			compound string
			item     pendingModelItem
		}
	}

	var sealed []sealedBlock
	var incomingBytes int64
	for ch, listItems := range byChannel {
		sort.Slice(listItems, func(i, j int) bool { return listItems[i].compound < listItems[j].compound })
		const chunkTarget = 256 * 1024
		for start := 0; start < len(listItems); {
			end := start
			cur := 0
			for end < len(listItems) && (cur == 0 || cur < chunkTarget) {
				cur += len(listItems[end].item.entry.Source) + len(listItems[end].item.entry.Translation) + 96
				end++
			}
			slice := listItems[start:end]
			recs := make([]BlockRecord, len(slice))
			for i, it := range slice {
				recs[i] = BlockRecord{
					Source:      it.item.entry.Source,
					Translation: it.item.entry.Translation,
					SourceLang:  it.item.entry.SourceLang,
					TargetLang:  it.item.entry.TargetLang,
					Scope:       it.item.entry.Scope,
				}
			}
			raw, err := encodeBlockLines(recs)
			if err != nil {
				return err
			}
			codec, packed := compressBlock(raw)
			bid := SHA256Hex(raw)
			sealed = append(sealed, sealedBlock{
				id:       bid,
				channel:  ch,
				codec:    codec,
				rawBytes: len(raw),
				data:     packed,
				items:    slice,
			})
			incomingBytes += int64(len(packed)) + int64(len(slice))*96
			start = end
		}
	}

	_ = s.trimModelCacheLocked(incomingBytes)

	now := time.Now().UnixMilli()
	s.mu.Lock()
	dirtySnap := make(map[string]int64, len(s.dirtyUsed))
	for bid, u := range s.dirtyUsed {
		dirtySnap[bid] = u
	}
	blockSeqs := make([]int64, len(sealed))
	for i := range sealed {
		s.useSeq++
		blockSeqs[i] = s.useSeq
	}
	s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtBlock, err := tx.Prepare(`INSERT OR IGNORE INTO blocks(id, codec, raw_bytes, data) VALUES(?, ?, ?, ?)`)
	if err != nil {
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtModelBlock, err := tx.Prepare(`INSERT OR IGNORE INTO model_blocks(block_id, channel, bytes, created_at, used_seq) VALUES(?, ?, ?, ?, ?)`)
	if err != nil {
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtModelBlockSeq, err := tx.Prepare(`UPDATE model_blocks SET used_seq = MAX(used_seq, ?) WHERE block_id = ?`)
	if err != nil {
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtSelCache, err := tx.Prepare(`SELECT block_id FROM model_cache WHERE base_k = ? AND scope = ?`)
	if err != nil {
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtInsCache, err := tx.Prepare(
		`INSERT INTO model_cache(base_k, scope, channel, block_id, slot, created_at)
		 VALUES(?, ?, ?, ?, ?, ?)
		 ON CONFLICT(base_k, scope) DO UPDATE SET channel=excluded.channel, block_id=excluded.block_id, slot=excluded.slot, created_at=excluded.created_at`,
	)
	if err != nil {
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtSelNorm, err := tx.Prepare(`SELECT block_id FROM model_cache_norm WHERE norm_k = ? AND scope = ?`)
	if err != nil {
		_ = stmtInsCache.Close()
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtInsNorm, err := tx.Prepare(
		`INSERT INTO model_cache_norm(norm_k, scope, base_k, channel, block_id, slot, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(norm_k, scope) DO UPDATE SET base_k=excluded.base_k, channel=excluded.channel, block_id=excluded.block_id, slot=excluded.slot, created_at=excluded.created_at`,
	)
	if err != nil {
		_ = stmtSelNorm.Close()
		_ = stmtInsCache.Close()
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtSelTpl, err := tx.Prepare(`SELECT block_id FROM cache_templates WHERE tpl_k = ? AND scope = ?`)
	if err != nil {
		_ = stmtInsNorm.Close()
		_ = stmtSelNorm.Close()
		_ = stmtInsCache.Close()
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtInsTpl, err := tx.Prepare(
		`INSERT INTO cache_templates(tpl_k, scope, source_k, channel, trust, block_id, slot, trans_tpl, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(tpl_k, scope) DO UPDATE SET source_k=excluded.source_k, channel=excluded.channel, trust=excluded.trust, block_id=excluded.block_id, slot=excluded.slot, trans_tpl=excluded.trans_tpl, created_at=excluded.created_at`,
	)
	if err != nil {
		_ = stmtSelTpl.Close()
		_ = stmtInsNorm.Close()
		_ = stmtSelNorm.Close()
		_ = stmtInsCache.Close()
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtsClosed := false
	closeStmts := func() {
		if stmtsClosed {
			return
		}
		stmtsClosed = true
		_ = stmtInsTpl.Close()
		_ = stmtSelTpl.Close()
		_ = stmtInsNorm.Close()
		_ = stmtSelNorm.Close()
		_ = stmtInsCache.Close()
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
	}
	defer closeStmts()

	replacedBlocks := make(map[string]bool)
	var addedModelBytes int64
	for i, b := range sealed {
		if _, err := stmtBlock.Exec(b.id, b.codec, b.rawBytes, b.data); err != nil {
			closeStmts()
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
		estBytes := int64(len(b.data)) + int64(len(b.items))*96
		for _, it := range b.items {
			if it.item.transTpl != "" {
				estBytes += int64(len(it.item.transTpl)) + 64
			}
		}
		mbRes, err := stmtModelBlock.Exec(b.id, b.channel, estBytes, now, blockSeqs[i])
		if err != nil {
			closeStmts()
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
		if n, _ := mbRes.RowsAffected(); n > 0 {
			addedModelBytes += estBytes
		}
		if _, err := stmtModelBlockSeq.Exec(blockSeqs[i], b.id); err != nil {
			closeStmts()
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
		for slot, it := range b.items {
			var prevBlockID string
			if err := stmtSelCache.QueryRow(it.item.baseKey, it.item.entry.Scope).Scan(&prevBlockID); err == nil && prevBlockID != "" && prevBlockID != b.id {
				replacedBlocks[prevBlockID] = true
			}
			if _, err := stmtInsCache.Exec(it.item.baseKey, it.item.entry.Scope, b.channel, b.id, slot, now); err != nil {
				closeStmts()
				_ = tx.Rollback()
				s.setWriteError("CACHE_COMMIT_FAILED")
				return err
			}
			if len(it.item.normKey) > 0 {
				var prevNormBlockID string
				if err := stmtSelNorm.QueryRow(it.item.normKey, it.item.entry.Scope).Scan(&prevNormBlockID); err == nil && prevNormBlockID != "" && prevNormBlockID != b.id {
					replacedBlocks[prevNormBlockID] = true
				}
				if _, err := stmtInsNorm.Exec(it.item.normKey, it.item.entry.Scope, it.item.baseKey, b.channel, b.id, slot, now); err != nil {
					closeStmts()
					_ = tx.Rollback()
					s.setWriteError("CACHE_COMMIT_FAILED")
					return err
				}
			}
			if len(it.item.tplKey) > 0 && it.item.transTpl != "" && it.item.trust != TemplateTrustNone && b.channel != "local" {
				var prevTplBlockID string
				if err := stmtSelTpl.QueryRow(it.item.tplKey, it.item.entry.Scope).Scan(&prevTplBlockID); err == nil && prevTplBlockID != "" && prevTplBlockID != b.id {
					replacedBlocks[prevTplBlockID] = true
				}
				if _, err := stmtInsTpl.Exec(it.item.tplKey, it.item.entry.Scope, it.item.baseKey, b.channel, string(it.item.trust), b.id, slot, it.item.transTpl, now); err != nil {
					closeStmts()
					_ = tx.Rollback()
					s.setWriteError("CACHE_COMMIT_FAILED")
					return err
				}
			}
		}
	}
	for bid, u := range dirtySnap {
		if _, err := stmtModelBlockSeq.Exec(u, bid); err != nil {
			closeStmts()
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
	}
	closeStmts()

	orphanModelBlocks, freedBytes, err := cleanupOrphanModelBlocksTx(tx, s.decoded, replacedBlocks)
	if err != nil {
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	if err := tx.Commit(); err != nil {
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	s.addModelBytes(addedModelBytes - freedBytes)
	s.dbWrites.Add(1)

	s.mu.Lock()
	for _, bid := range orphanModelBlocks {
		delete(s.dirtyUsed, bid)
	}
	for k, committed := range batch {
		if cur, ok := s.pending[k]; ok && cur.entry.Translation == committed.entry.Translation {
			s.pendingBytes -= cur.bytes
			delete(s.pending, k)
			if cur.normCompound != "" {
				if pn, ok := s.pendingNorm[cur.normCompound]; ok && pn.ownerCompound == k && pn.entry.Translation == committed.entry.Translation {
					s.deletePendingNormLocked(cur.normHex, cur.normCompound)
				}
			}
			if cur.tplCompound != "" {
				if pt, ok := s.pendingTpl[cur.tplCompound]; ok && pt.ownerCompound == k && pt.entry.Translation == committed.entry.Translation {
					s.deletePendingTplLocked(cur.tplHex, cur.tplCompound)
				}
			}
		}
	}
	for bid, flushedSeq := range dirtySnap {
		if cur, ok := s.dirtyUsed[bid]; ok && cur == flushedSeq {
			delete(s.dirtyUsed, bid)
		}
	}
	if s.pendingBytes < 0 {
		s.pendingBytes = 0
	}
	s.writeError = ""
	s.mu.Unlock()

	for _, b := range sealed {
		for _, it := range b.items {
			s.hot.Set(it.compound, hotCacheEntry{value: it.item.entry.Translation, blockID: b.id}, int64(len(it.item.entry.Source)+len(it.item.entry.Translation))+128)
		}
	}

	return s.trimModelCacheLocked(0)
}

func (s *Store) setWriteError(code string) {
	s.mu.Lock()
	s.writeError = code
	s.mu.Unlock()
}

func (s *Store) TrimModelCache(incomingBytes int64) error {
	s.flushMu.Lock()
	defer s.flushMu.Unlock()
	return s.trimModelCacheLocked(incomingBytes)
}

func (s *Store) trimModelCacheLocked(incomingBytes int64) error {
	s.mu.Lock()
	budget := s.budgetBytes
	dirtyCopy := make(map[string]int64, len(s.dirtyUsed))
	for bid, u := range s.dirtyUsed {
		dirtyCopy[bid] = u
	}
	s.mu.Unlock()

	used := s.modelBytes.Load()
	if used+incomingBytes <= budget {
		return nil
	}

	rows, err := s.readDB.Query(`SELECT block_id, bytes, used_seq FROM model_blocks ORDER BY used_seq ASC, seq ASC`)
	if err != nil {
		return err
	}
	type candidate struct {
		blockID string
		bytes   int64
		usedSeq int64
		seqIdx  int
	}
	var all []candidate
	for rows.Next() {
		var c candidate
		if rows.Scan(&c.blockID, &c.bytes, &c.usedSeq) == nil {
			if d, ok := dirtyCopy[c.blockID]; ok && d > c.usedSeq {
				c.usedSeq = d
			}
			c.seqIdx = len(all)
			all = append(all, c)
		}
	}
	_ = rows.Close()
	sort.Slice(all, func(i, j int) bool {
		if all[i].usedSeq != all[j].usedSeq {
			return all[i].usedSeq < all[j].usedSeq
		}
		return all[i].seqIdx < all[j].seqIdx
	})
	var victims []candidate
	cur := used
	for _, c := range all {
		victims = append(victims, c)
		cur -= c.bytes
		if cur+incomingBytes <= budget {
			break
		}
	}
	if len(victims) == 0 {
		return nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	for _, v := range victims {
		if _, err := tx.Exec(`DELETE FROM model_cache WHERE block_id = ?`, v.blockID); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.Exec(`DELETE FROM model_cache_norm WHERE block_id = ?`, v.blockID); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.Exec(`DELETE FROM cache_templates WHERE block_id = ? AND channel != 'pack'`, v.blockID); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.Exec(`DELETE FROM model_blocks WHERE block_id = ?`, v.blockID); err != nil {
			_ = tx.Rollback()
			return err
		}
		deleteUnreferencedBlockTx(tx, s.decoded, v.blockID)
	}
	var evictedBytes int64
	for _, v := range victims {
		evictedBytes += v.bytes
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.addModelBytes(-evictedBytes)
	s.dbWrites.Add(1)
	s.mu.Lock()
	for _, v := range victims {
		delete(s.dirtyUsed, v.blockID)
	}
	s.mu.Unlock()
	s.hot.Clear()
	return nil
}

func (s *Store) ClearModelCache() error {
	s.flushMu.Lock()
	defer s.flushMu.Unlock()
	return s.clearModelCacheLocked()
}

func (s *Store) clearModelCacheLocked() error {
	s.mu.Lock()
	s.pending = make(map[string]pendingModelItem)
	s.pendingNorm = make(map[string]pendingNormItem)
	s.pendingNormByKey = make(map[string]map[string]pendingNormItem)
	s.pendingTpl = make(map[string]pendingTplItem)
	s.pendingTplByKey = make(map[string]map[string]pendingTplItem)
	s.pendingBytes = 0
	s.dirtyUsed = make(map[string]int64)
	s.cacheStats = make(map[string]*scopeCounter)
	s.writeError = ""
	s.mu.Unlock()
	s.hot.Clear()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT block_id FROM model_blocks`)
	var blockIDs []string
	if err == nil {
		for rows.Next() {
			var bid string
			if rows.Scan(&bid) == nil {
				blockIDs = append(blockIDs, bid)
			}
		}
		_ = rows.Close()
	}
	if _, err := tx.Exec(`DELETE FROM model_cache`); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM model_cache_norm`); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM cache_templates WHERE channel != 'pack'`); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM model_blocks`); err != nil {
		_ = tx.Rollback()
		return err
	}
	for _, bid := range blockIDs {
		deleteUnreferencedBlockTx(tx, s.decoded, bid)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.modelBytes.Store(0)
	s.dbWrites.Add(1)
	return nil
}

func cleanupOrphanModelBlocksTx(tx *sql.Tx, decoded *ByteLRU[*decodedBlock], candidates map[string]bool) ([]string, int64, error) {
	if len(candidates) == 0 {
		return nil, 0, nil
	}
	ids := make([]string, 0, len(candidates))
	for bid := range candidates {
		if bid != "" {
			ids = append(ids, bid)
		}
	}
	if len(ids) == 0 {
		return nil, 0, nil
	}
	sort.Strings(ids)
	var orphans []string
	var freedBytes int64
	const chunkSize = 200
	for start := 0; start < len(ids); start += chunkSize {
		end := start + chunkSize
		if end > len(ids) {
			end = len(ids)
		}
		chunk := ids[start:end]
		placeholders := make([]string, len(chunk))
		args := make([]any, len(chunk))
		for i, bid := range chunk {
			placeholders[i] = "?"
			args[i] = bid
		}
		inList := strings.Join(placeholders, ",")
		referenced := make(map[string]bool)
		for _, tbl := range []string{"model_cache", "model_cache_norm", "cache_templates"} {
			q := `SELECT DISTINCT block_id FROM ` + tbl + ` WHERE block_id IN (` + inList + `)`
			rows, err := tx.Query(q, args...)
			if err != nil {
				return nil, 0, err
			}
			for rows.Next() {
				var bid string
				if rows.Scan(&bid) == nil && bid != "" {
					referenced[bid] = true
				}
			}
			rErr := rows.Err()
			_ = rows.Close()
			if rErr != nil {
				return nil, 0, rErr
			}
		}
		for _, bid := range chunk {
			if referenced[bid] {
				continue
			}
			var bBytes int64
			_ = tx.QueryRow(`SELECT bytes FROM model_blocks WHERE block_id = ?`, bid).Scan(&bBytes)
			res, err := tx.Exec(`DELETE FROM model_blocks WHERE block_id = ?`, bid)
			if err != nil {
				return nil, 0, err
			}
			if n, _ := res.RowsAffected(); n > 0 {
				freedBytes += bBytes
			}
			orphans = append(orphans, bid)
			deleteUnreferencedBlockTx(tx, decoded, bid)
		}
	}
	return orphans, freedBytes, nil
}

func deleteUnreferencedBlockTx(tx *sql.Tx, decoded *ByteLRU[*decodedBlock], blockID string) {
	if blockID == "" {
		return
	}
	res, err := tx.Exec(`
		DELETE FROM blocks
		WHERE id = ?
		  AND NOT EXISTS (SELECT 1 FROM model_cache WHERE block_id = ?)
		  AND NOT EXISTS (SELECT 1 FROM model_cache_norm WHERE block_id = ?)
		  AND NOT EXISTS (SELECT 1 FROM cache_templates WHERE block_id = ?)
		  AND NOT EXISTS (SELECT 1 FROM pack_rows WHERE block_id = ?)
		  AND NOT EXISTS (SELECT 1 FROM revisions WHERE block_id = ?)`,
		blockID, blockID, blockID, blockID, blockID, blockID,
	)
	if err == nil {
		if n, _ := res.RowsAffected(); n > 0 && decoded != nil {
			decoded.Delete(blockID)
		}
	}
}

func (s *Store) Counters() (lookups, hits int64) {
	if s == nil {
		return 0, 0
	}
	s.mu.RLock()
	lookups = s.lookups
	hits = s.hits
	s.mu.RUnlock()
	return lookups, hits
}

func (s *Store) Status() StoreStatus {
	var revisions, packs, packEntries, localEntries, cloudEntries int
	var modelCacheBytes, totalBlockBytes int64
	_ = s.readDB.QueryRow(`SELECT COUNT(DISTINCT k) FROM revisions`).Scan(&revisions)
	_ = s.readDB.QueryRow(`SELECT COUNT(*) FROM packs WHERE active > 0 OR staging IS NOT NULL`).Scan(&packs)
	_ = s.readDB.QueryRow(`
		SELECT COALESCE(SUM(sn.entries), 0)
		FROM packs p
		JOIN snapshots sn ON sn.pack = p.id AND sn.version = p.active
		WHERE p.active > 0`).Scan(&packEntries)
	_ = s.readDB.QueryRow(`SELECT COUNT(*) FROM model_cache WHERE channel = 'local'`).Scan(&localEntries)
	_ = s.readDB.QueryRow(`SELECT COUNT(*) FROM model_cache WHERE channel = 'cloud'`).Scan(&cloudEntries)
	modelCacheBytes = s.modelBytes.Load()
	_ = s.readDB.QueryRow(`SELECT COALESCE(SUM(LENGTH(data)), 0) FROM blocks`).Scan(&totalBlockBytes)

	packList, _ := s.ListPacks()
	usageView, _ := s.UsageSummary()

	s.mu.RLock()
	pendingCount := len(s.pending)
	pendingBytes := s.pendingBytes
	droppedPending := s.droppedPending
	budget := s.budgetBytes
	writeErr := s.writeError
	lookups := s.lookups
	hits := s.hits
	s.mu.RUnlock()

	return StoreStatus{
		Revisions:         revisions,
		Packs:             packs,
		PackEntries:       packEntries,
		ModelEntries:      localEntries + cloudEntries,
		LocalCacheEntries: localEntries,
		CloudCacheEntries: cloudEntries,
		ModelCacheBytes:   modelCacheBytes,
		TotalBlockBytes:   totalBlockBytes,
		PendingEntries:    pendingCount,
		PendingBytes:      pendingBytes,
		DroppedPending:    droppedPending,
		BudgetBytes:       budget,
		WriteError:        writeErr,
		Lookups:           lookups,
		Hits:              hits,
		PackList:          packList,
		Usage:             usageView,
	}
}
