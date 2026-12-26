package store

import (
	"encoding/hex"
	"errors"
	"strings"
	"time"
	"unicode/utf8"
)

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
