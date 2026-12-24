package store

import (
	"database/sql"
	"encoding/hex"
	"errors"
	"sort"
	"strings"
	"time"
)

func queryBlockIDsTx(tx *sql.Tx, query string, args ...any) ([]string, error) {
	rows, err := tx.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var bid string
		if err := rows.Scan(&bid); err != nil {
			return nil, err
		}
		ids = append(ids, bid)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return ids, nil
}

func (s *Store) SaveRevision(entry RevisionEntry) (int, bool, error) {
	source := NormalizeSource(entry.Source)
	translation := strings.TrimSpace(entry.Translation)
	if source == "" || len(source) > 24000 || !s.validator(source, translation) {
		return 0, false, errors.New("INVALID_TRANSLATION")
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
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec(`INSERT OR IGNORE INTO blocks(id, codec, raw_bytes, data) VALUES(?, ?, ?, ?)`, blockID, codec, len(raw), packed); err != nil {
		return 0, false, err
	}
	if _, err := tx.Exec(
		`INSERT INTO revisions(k, revision, source_lang, target_lang, domain, block_id, slot, created_at, trace_id) VALUES(?, ?, ?, ?, ?, ?, 0, ?, ?)`,
		key, nextRev, srcLang, tgtLang, domain, blockID, now, entry.TraceID,
	); err != nil {
		return 0, false, err
	}
	cutoff := nextRev - MaxRevisionHistory
	if cutoff > 0 {
		oldBlocks, qErr := queryBlockIDsTx(tx, `SELECT block_id FROM revisions WHERE k = ? AND revision <= ?`, key, cutoff)
		if qErr != nil {
			return 0, false, qErr
		}
		if _, err := tx.Exec(`DELETE FROM revisions WHERE k = ? AND revision <= ?`, key, cutoff); err != nil {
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

func (s *Store) DeleteRevision(keyHex string) error {
	key, err := hex.DecodeString(strings.TrimSpace(keyHex))
	if err != nil || len(key) != 32 {
		return errors.New("INVALID_REVISION_KEY")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	blockIDs, err := queryBlockIDsTx(tx, `SELECT DISTINCT block_id FROM revisions WHERE k = ?`, key)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM revisions WHERE k = ?`, key); err != nil {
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
	defer func() { _ = tx.Rollback() }()
	blockIDs, err := queryBlockIDsTx(tx, `SELECT DISTINCT block_id FROM revisions`)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM revisions`); err != nil {
		return err
	}
	for _, bid := range blockIDs {
		deleteUnreferencedBlockTx(tx, s.decoded, bid)
	}
	return tx.Commit()
}

const MaxPendingBytes = 8 * MiB

type pendingEntry struct {
	compound string
	item     pendingModelItem
}

func (s *Store) EnqueueModelCache(entries []ModelCacheEntry) error {
	needFlush := false
	for _, raw := range entries {
		src := NormalizeSource(raw.Source)
		tr := strings.TrimSpace(raw.Translation)
		sc := strings.TrimSpace(raw.Scope)
		if src == "" || len(src) > 24000 || sc == "" || !s.validator(src, tr) {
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

		s.hot.Set(compoundKey, tr, int64(len(src)+len(tr))+128)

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
		if s.pendingBytes >= 4*MiB && s.writeError == "" {
			needFlush = true
		} else if s.flushTimer == nil && !s.closed && s.writeError == "" {
			s.flushTimer = time.AfterFunc(15*time.Second, func() {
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

	byChannel := make(map[string][]pendingEntry)
	for k, v := range batch {
		byChannel[v.entry.Channel] = append(byChannel[v.entry.Channel], pendingEntry{compound: k, item: v})
	}

	type sealedBlock struct {
		id       string
		channel  string
		codec    int
		rawBytes int
		data     []byte
		items    []pendingEntry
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
			sealed = append(sealed, sealedBlock{
				id:       SHA256Hex(raw),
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

	_ = s.TrimModelCache(incomingBytes)

	now := time.Now().UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, b := range sealed {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO blocks(id, codec, raw_bytes, data) VALUES(?, ?, ?, ?)`, b.id, b.codec, b.rawBytes, b.data); err != nil {
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
		estBytes := int64(len(b.data)) + int64(len(b.items))*96
		if _, err := tx.Exec(`INSERT OR IGNORE INTO model_blocks(block_id, channel, bytes, created_at) VALUES(?, ?, ?, ?)`, b.id, b.channel, estBytes, now); err != nil {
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
				s.setWriteError("CACHE_COMMIT_FAILED")
				return err
			}
		}
	}
	if err := tx.Commit(); err != nil {
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}

	s.mu.Lock()
	for k, committed := range batch {
		if cur, ok := s.pending[k]; ok && cur.entry.Translation == committed.entry.Translation {
			s.pendingBytes -= cur.bytes
			delete(s.pending, k)
		}
	}
	if s.pendingBytes < 0 {
		s.pendingBytes = 0
	}
	s.writeError = ""
	s.mu.Unlock()

	return s.TrimModelCache(0)
}

func (s *Store) setWriteError(code string) {
	s.mu.Lock()
	s.writeError = code
	s.mu.Unlock()
}

func (s *Store) TrimModelCache(incomingBytes int64) error {
	s.mu.Lock()
	budget := s.budgetBytes
	s.mu.Unlock()

	var used int64
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(bytes), 0) FROM model_blocks`).Scan(&used)
	if used+incomingBytes <= budget {
		return nil
	}

	rows, err := s.db.Query(`SELECT block_id, bytes FROM model_blocks ORDER BY seq ASC`)
	if err != nil {
		return err
	}
	defer rows.Close()
	type victim struct {
		blockID string
		bytes   int64
	}
	var victims []victim
	cur := used
	for rows.Next() {
		var v victim
		if err := rows.Scan(&v.blockID, &v.bytes); err != nil {
			return err
		}
		victims = append(victims, v)
		cur -= v.bytes
		if cur+incomingBytes <= budget {
			break
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(victims) == 0 {
		return nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, v := range victims {
		if _, err := tx.Exec(`DELETE FROM model_cache WHERE block_id = ?`, v.blockID); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM model_blocks WHERE block_id = ?`, v.blockID); err != nil {
			return err
		}
		deleteUnreferencedBlockTx(tx, s.decoded, v.blockID)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.hot.Clear()
	return nil
}

func (s *Store) ClearModelCache() error {
	s.mu.Lock()
	s.pending = make(map[string]pendingModelItem)
	s.pendingBytes = 0
	s.writeError = ""
	s.mu.Unlock()
	s.hot.Clear()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	blockIDs, err := queryBlockIDsTx(tx, `SELECT block_id FROM model_blocks`)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM model_cache`); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM model_blocks`); err != nil {
		return err
	}
	for _, bid := range blockIDs {
		deleteUnreferencedBlockTx(tx, s.decoded, bid)
	}
	return tx.Commit()
}
