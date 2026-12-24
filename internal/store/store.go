package store

import (
	"context"
	"database/sql"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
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

	flushMu       sync.Mutex
	mu            sync.Mutex
	budgetBytes   int64
	pending       map[string]pendingModelItem
	pendingBytes  int64
	flushTimer    *time.Timer
	writeError    string
	closed        bool
	lookups       int64
	hits          int64
	useSeq        int64
	dirtyUsed     map[string]int64
	cacheStats    map[string]*scopeCounter
	statsSince    time.Time
	flushInterval time.Duration
	dbWrites      atomic.Int64

	hot     *ByteLRU[hotCacheEntry]
	decoded *ByteLRU[*decodedBlock]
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
		db:            db,
		path:          absPath,
		validator:     validator,
		budgetBytes:   DefaultModelBudgetBytes,
		pending:       make(map[string]pendingModelItem),
		dirtyUsed:     make(map[string]int64),
		cacheStats:    make(map[string]*scopeCounter),
		statsSince:    time.Now().UTC(),
		flushInterval: 15 * time.Second,
		hot:           NewByteLRU[hotCacheEntry](8 * MiB),
		decoded:       NewByteLRU[*decodedBlock](16 * MiB),
	}
	if err := s.runMigrations(); err != nil {
		_ = db.Close()
		return nil, err
	}
	var maxUseSeq int64
	_ = db.QueryRow(`SELECT COALESCE(MAX(used_seq), 0) FROM model_blocks`).Scan(&maxUseSeq)
	s.useSeq = maxUseSeq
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

func (s *Store) readBlockRecord(blockID string, slot int) (*BlockRecord, bool) {
	if blockID == "" || slot < 0 {
		return nil, false
	}
	if blk, ok := s.decoded.Get(blockID); ok {
		return blk.readSlot(slot)
	}
	var codec int
	var rawBytes int64
	var data []byte
	err := s.db.QueryRow(`SELECT codec, raw_bytes, data FROM blocks WHERE id = ?`, blockID).Scan(&codec, &rawBytes, &data)
	if err != nil {
		return nil, false
	}
	raw, err := decompressBlock(data, codec, max(rawBytes+1024, 8*MiB))
	if err != nil {
		return nil, false
	}
	blk := parseDecodedBlock(raw)
	s.decoded.Set(blockID, blk, int64(len(raw))+256)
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

func (s *Store) LookupBatch(_ context.Context, items []LookupItem, opts LookupOptions) (LookupResult, error) {
	if len(items) == 0 {
		return LookupResult{Translations: []*string{}, Sources: []string{}}, nil
	}
	enabledPacks, err := s.enabledPacks()
	if err != nil {
		return LookupResult{}, err
	}

	out := make([]*string, len(items))
	sources := make([]string, len(items))
	hits := 0

	var scopes []string
	if len(opts.Scopes) > 0 {
		for _, sc := range opts.Scopes {
			if t := strings.TrimSpace(sc); t != "" {
				scopes = append(scopes, t)
			}
		}
		scopes = dedupStrings(scopes)
	} else {
		if strings.TrimSpace(opts.PreferredScope) != "" {
			scopes = append(scopes, strings.TrimSpace(opts.PreferredScope))
		}
		if strings.TrimSpace(opts.FallbackScope) != "" && opts.FallbackScope != opts.PreferredScope {
			scopes = append(scopes, strings.TrimSpace(opts.FallbackScope))
		}
	}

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

		var resolved string
		var resolvedSource string

		// 1. User revisions (exact domain -> *)
	revisionLoop:
		for _, dom := range candidateDomains {
			for _, sl := range candidateLangs {
				rk := DictKey(item.Source, sl, normTgtLang, dom)
				var blockID string
				var slot int
				err := s.db.QueryRow(`SELECT block_id, slot FROM revisions WHERE k = ? ORDER BY revision DESC LIMIT 1`, rk).Scan(&blockID, &slot)
				if err == nil {
					if rec, ok := s.readBlockRecord(blockID, slot); ok && s.validator(item.Source, rec.Translation) {
						resolved = rec.Translation
						resolvedSource = "user"
						break revisionLoop
					}
				}
			}
		}

		// 2. Enabled dictionary packs (ordered by priority DESC, id ASC)
		if resolved == "" {
			for _, p := range enabledPacks {
				normPackSrc := NormalizeLang(p.SourceLang)
				normPackTgt := NormalizeLang(p.TargetLang)
				langOK := normPackSrc == "*" || normPackSrc == normSrcLang || (normSrcLang == "auto" && normPackSrc == inferredLang)
				if !langOK || normPackTgt != normTgtLang {
					continue
				}
				if p.Domain != "*" && p.Domain != domain {
					continue
				}
				pk := DictKey(item.Source, p.SourceLang, p.TargetLang, p.Domain)
				var blockID sql.NullString
				var slot sql.NullInt64
				var deleted int
				err := s.db.QueryRow(
					`SELECT block_id, slot, deleted FROM pack_rows WHERE pack = ? AND k = ? AND vfrom >= ? AND vfrom <= ? AND (vto IS NULL OR vto > ?) ORDER BY vfrom DESC LIMIT 1`,
					p.ID, pk, p.Root, p.Active, p.Active,
				).Scan(&blockID, &slot, &deleted)
				if err == nil && deleted == 0 && blockID.Valid && slot.Valid {
					if rec, ok := s.readBlockRecord(blockID.String, int(slot.Int64)); ok && s.validator(item.Source, rec.Translation) {
						resolved = rec.Translation
						resolvedSource = "pack:" + p.ID
						break
					}
				}
			}
		}

		// 3. Cross-site model cache (ordered scopes -> optional fallback any)
		itemScopes := scopes
		if idx < len(opts.ItemScopes) && len(opts.ItemScopes[idx]) > 0 {
			itemScopes = opts.ItemScopes[idx]
		}
		if resolved == "" && !opts.DictionaryOnly && (len(itemScopes) > 0 || opts.FallbackAny) {
		modelLoop:
			for _, sc := range itemScopes {
				scopeMatched := false
				for _, sl := range candidateLangs {
					baseKey := ModelBaseKey(item.Source, sl, normTgtLang)
					compoundKey := hex.EncodeToString(baseKey) + "|" + sc
					if hotVal, ok := s.hot.Get(compoundKey); ok {
						if s.validator(item.Source, hotVal.value) {
							resolved = hotVal.value
							if strings.HasPrefix(sc, "local:") {
								resolvedSource = "local-cache"
							} else {
								resolvedSource = "cloud-cache"
							}
							if hotVal.blockID != "" {
								s.recordBlockHit(hotVal.blockID)
							}
							scopeMatched = true
							s.recordScopeStat(sc, true)
							break modelLoop
						}
						s.hot.Delete(compoundKey)
					}

					s.mu.Lock()
					pend, hasPend := s.pending[compoundKey]
					s.mu.Unlock()
					if hasPend && s.validator(item.Source, pend.entry.Translation) {
						resolved = pend.entry.Translation
						if pend.entry.Channel == "local" {
							resolvedSource = "local-cache"
						} else {
							resolvedSource = "cloud-cache"
						}
						s.hot.Set(compoundKey, hotCacheEntry{value: resolved}, int64(len(item.Source)+len(resolved))+128)
						scopeMatched = true
						s.recordScopeStat(sc, true)
						break modelLoop
					}

					var channel, blockID string
					var slot int
					err := s.db.QueryRow(`SELECT channel, block_id, slot FROM model_cache WHERE base_k = ? AND scope = ?`, baseKey, sc).Scan(&channel, &blockID, &slot)
					if err == nil {
						if rec, ok := s.readBlockRecord(blockID, slot); ok && s.validator(item.Source, rec.Translation) {
							resolved = rec.Translation
							if channel == "local" {
								resolvedSource = "local-cache"
							} else {
								resolvedSource = "cloud-cache"
							}
							s.recordBlockHit(blockID)
							s.hot.Set(compoundKey, hotCacheEntry{value: resolved, blockID: blockID}, int64(len(item.Source)+len(resolved))+128)
							scopeMatched = true
							s.recordScopeStat(sc, true)
							break modelLoop
						}
					}
				}
				if !scopeMatched {
					s.recordScopeStat(sc, false)
				}
			}

			if resolved == "" && opts.FallbackAny {
			fallbackLoop:
				for _, sl := range candidateLangs {
					baseKey := ModelBaseKey(item.Source, sl, normTgtLang)
					var fbScope, blockID string
					var slot int
					err := s.db.QueryRow(`SELECT scope, block_id, slot FROM model_cache WHERE base_k = ? ORDER BY created_at DESC LIMIT 1`, baseKey).Scan(&fbScope, &blockID, &slot)
					if err == nil {
						if rec, ok := s.readBlockRecord(blockID, slot); ok && s.validator(item.Source, rec.Translation) {
							resolved = rec.Translation
							resolvedSource = "cache_fallback"
							s.recordBlockHit(blockID)
							s.recordScopeStat(fbScope, true)
							break fallbackLoop
						}
					}
				}
			}
		}

		if resolved != "" {
			val := resolved
			out[idx] = &val
			sources[idx] = resolvedSource
			hits++
		} else {
			sources[idx] = "miss"
		}
	}

	s.mu.Lock()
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
	err := s.db.QueryRow(`SELECT revision, block_id, slot FROM revisions WHERE k = ? ORDER BY revision DESC LIMIT 1`, key).Scan(&latestRev, &latestBlock, &latestSlot)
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
	return nextRev, false, nil
}

func (s *Store) ListRevisions(limit int) ([]RevisionEntry, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	rows, err := s.db.Query(`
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
	rows, err := s.db.Query(`SELECT revision, block_id, slot, created_at, trace_id FROM revisions WHERE k = ? ORDER BY revision DESC LIMIT 20`, key)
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
	return tx.Commit()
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
	return tx.Commit()
}

func (s *Store) EnqueueModelCache(entries []ModelCacheEntry) error {
	needFlush := false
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
		itemBytes := int64(len(src)+len(tr)+len(sc)) + 128

		s.hot.Set(compoundKey, hotCacheEntry{value: tr}, int64(len(src)+len(tr))+128)

		s.mu.Lock()
		if prev, ok := s.pending[compoundKey]; ok {
			if prev.entry.Translation == tr {
				s.mu.Unlock()
				continue
			}
			s.pendingBytes -= prev.bytes
		}
		s.pending[compoundKey] = pendingModelItem{
			baseKey: baseKey,
			entry: ModelCacheEntry{
				Source:      src,
				Translation: tr,
				SourceLang:  srcLang,
				TargetLang:  tgtLang,
				Channel:     channel,
				Scope:       sc,
			},
			bytes: itemBytes,
		}
		s.pendingBytes += itemBytes
		interval := s.flushInterval
		if interval <= 0 {
			interval = 15 * time.Second
		}
		if s.pendingBytes >= 4*MiB && s.writeError == "" {
			needFlush = true
		} else if s.flushTimer == nil && !s.closed && s.writeError == "" {
			s.flushTimer = time.AfterFunc(interval, func() {
				_ = s.Flush()
			})
		}
		s.mu.Unlock()
	}
	if needFlush {
		return s.Flush()
	}
	return nil
}

func (s *Store) Flush() error {
	s.flushMu.Lock()
	defer s.flushMu.Unlock()
	return s.flushLocked()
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
	for i, b := range sealed {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO blocks(id, codec, raw_bytes, data) VALUES(?, ?, ?, ?)`, b.id, b.codec, b.rawBytes, b.data); err != nil {
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
		estBytes := int64(len(b.data)) + int64(len(b.items))*96
		if _, err := tx.Exec(`INSERT OR IGNORE INTO model_blocks(block_id, channel, bytes, created_at, used_seq) VALUES(?, ?, ?, ?, ?)`, b.id, b.channel, estBytes, now, blockSeqs[i]); err != nil {
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
		if _, err := tx.Exec(`UPDATE model_blocks SET used_seq = MAX(used_seq, ?) WHERE block_id = ?`, blockSeqs[i], b.id); err != nil {
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
		for slot, it := range b.items {
			if _, err := tx.Exec(
				`INSERT INTO model_cache(base_k, scope, channel, block_id, slot, created_at)
				 VALUES(?, ?, ?, ?, ?, ?)
				 ON CONFLICT(base_k, scope) DO UPDATE SET channel=excluded.channel, block_id=excluded.block_id, slot=excluded.slot, created_at=excluded.created_at`,
				it.item.baseKey, it.item.entry.Scope, b.channel, b.id, slot, now,
			); err != nil {
				_ = tx.Rollback()
				s.setWriteError("CACHE_COMMIT_FAILED")
				return err
			}
		}
	}
	for bid, u := range dirtySnap {
		if _, err := tx.Exec(`UPDATE model_blocks SET used_seq = MAX(used_seq, ?) WHERE block_id = ?`, u, bid); err != nil {
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	s.dbWrites.Add(1)

	s.mu.Lock()
	for k, committed := range batch {
		if cur, ok := s.pending[k]; ok && cur.entry.Translation == committed.entry.Translation {
			s.pendingBytes -= cur.bytes
			delete(s.pending, k)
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

	var used int64
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(bytes), 0) FROM model_blocks`).Scan(&used)
	if used+incomingBytes <= budget {
		return nil
	}

	rows, err := s.db.Query(`SELECT block_id, bytes, used_seq FROM model_blocks ORDER BY used_seq ASC, seq ASC`)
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
		if _, err := tx.Exec(`DELETE FROM model_blocks WHERE block_id = ?`, v.blockID); err != nil {
			_ = tx.Rollback()
			return err
		}
		deleteUnreferencedBlockTx(tx, s.decoded, v.blockID)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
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
	s.dbWrites.Add(1)
	return nil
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

func (s *Store) Status() StoreStatus {
	var revisions, packs, packEntries, localEntries, cloudEntries int
	var modelCacheBytes, totalBlockBytes int64
	_ = s.db.QueryRow(`SELECT COUNT(DISTINCT k) FROM revisions`).Scan(&revisions)
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM packs WHERE active > 0 OR staging IS NOT NULL`).Scan(&packs)
	_ = s.db.QueryRow(`
		SELECT COALESCE(SUM(sn.entries), 0)
		FROM packs p
		JOIN snapshots sn ON sn.pack = p.id AND sn.version = p.active
		WHERE p.active > 0`).Scan(&packEntries)
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM model_cache WHERE channel = 'local'`).Scan(&localEntries)
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM model_cache WHERE channel = 'cloud'`).Scan(&cloudEntries)
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(bytes), 0) FROM model_blocks`).Scan(&modelCacheBytes)
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(LENGTH(data)), 0) FROM blocks`).Scan(&totalBlockBytes)

	packList, _ := s.ListPacks()
	usageView, _ := s.UsageSummary()

	s.mu.Lock()
	pendingCount := len(s.pending)
	pendingBytes := s.pendingBytes
	budget := s.budgetBytes
	writeErr := s.writeError
	lookups := s.lookups
	hits := s.hits
	s.mu.Unlock()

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
		BudgetBytes:       budget,
		WriteError:        writeErr,
		Lookups:           lookups,
		Hits:              hits,
		PackList:          packList,
		Usage:             usageView,
	}
}
