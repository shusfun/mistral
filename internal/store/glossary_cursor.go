package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

func (s *Store) UndoGlossaryBatch(batchID string) (int, error) {
	batchID = strings.TrimSpace(batchID)
	if batchID == "" {
		return 0, ErrGlossaryBatchMissing
	}
	now := time.Now().UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var status string
	var batchCreatedAt int64
	if err := tx.QueryRow(`SELECT status, created_at FROM glossary_batches WHERE id = ?`, batchID).Scan(&status, &batchCreatedAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return 0, ErrGlossaryBatchMissing
		}
		return 0, err
	}
	if status == "undone" {
		return 0, ErrGlossaryBatchUndone
	}
	rows, err := tx.Query(
		`SELECT entry_id, en_norm, target_lang, action, before_json FROM glossary_changes WHERE batch_id = ? ORDER BY id DESC`,
		batchID,
	)
	if err != nil {
		return 0, err
	}
	type change struct {
		entryID    int64
		enNorm     string
		targetLang string
		action     string
		beforeJSON sql.NullString
	}
	var list []change
	for rows.Next() {
		var c change
		if err := rows.Scan(&c.entryID, &c.enNorm, &c.targetLang, &c.action, &c.beforeJSON); err != nil {
			_ = rows.Close()
			return 0, err
		}
		list = append(list, c)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, err
	}
	_ = rows.Close()

	reverted := 0
	for _, c := range list {
		// Never overwrite an entry that the user later edited or recreated manually.
		var curSource string
		var curUpdatedAt int64
		foundCur := false
		if err := tx.QueryRow(`SELECT source, updated_at FROM glossary_entries WHERE id = ?`, c.entryID).Scan(&curSource, &curUpdatedAt); err == nil {
			foundCur = true
		} else if c.enNorm != "" && c.targetLang != "" {
			if err := tx.QueryRow(`SELECT source, updated_at FROM glossary_entries WHERE en_norm = ? AND target_lang = ?`, c.enNorm, c.targetLang).Scan(&curSource, &curUpdatedAt); err == nil {
				foundCur = true
			}
		}
		if foundCur && curSource == "manual" {
			if c.action != "reject" || curUpdatedAt > batchCreatedAt {
				continue
			}
		}
		if c.action == "add" {
			res, err := tx.Exec(`DELETE FROM glossary_entries WHERE id = ? AND source != 'manual'`, c.entryID)
			if err != nil {
				return 0, err
			}
			if aff, _ := res.RowsAffected(); aff > 0 {
				reverted++
			}
			continue
		}
		if !c.beforeJSON.Valid || c.beforeJSON.String == "" {
			continue
		}
		var prev GlossaryEntry
		if err := json.Unmarshal([]byte(c.beforeJSON.String), &prev); err != nil {
			continue
		}
		keepInt := 0
		if prev.KeepOriginal {
			keepInt = 1
		}
		if _, err := tx.Exec(
			`INSERT INTO glossary_entries(id, en, en_norm, target_lang, translation, keep_original, source, status, confidence, examples_json, inconsistent_json, created_at, updated_at)
			 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(en_norm, target_lang) DO UPDATE SET
			   en=excluded.en, translation=excluded.translation, keep_original=excluded.keep_original,
			   source=excluded.source, status=excluded.status, confidence=excluded.confidence,
			   examples_json=excluded.examples_json, inconsistent_json=excluded.inconsistent_json, updated_at=excluded.updated_at`,
			prev.ID, prev.EN, prev.ENNorm, prev.TargetLang, prev.Translation, keepInt,
			prev.Source, prev.Status, prev.Confidence,
			encodeStringSliceJSON(prev.Examples), encodeStringSliceJSON(prev.Inconsistent), prev.CreatedAt, now,
		); err != nil {
			return 0, err
		}
		reverted++
	}
	if _, err := tx.Exec(`UPDATE glossary_batches SET status = 'undone', undone_at = ? WHERE id = ?`, now, batchID); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	s.dbWrites.Add(1)
	return reverted, nil
}

// GetGlossaryCursor reads the composite curation cursor from store_meta.
// When absent, it falls back to glossary_curate_state.last_cache_created_at.
func (s *Store) GetGlossaryCursor() (CacheSampleCursor, error) {
	raw, ok, err := s.GetMeta(glossaryCurateCursorMetaKey)
	if err != nil {
		return CacheSampleCursor{}, err
	}
	if ok && strings.TrimSpace(raw) != "" {
		var cur CacheSampleCursor
		if err := json.Unmarshal([]byte(raw), &cur); err == nil {
			if cur.CreatedAt < 0 {
				cur.CreatedAt = 0
			}
			return cur, nil
		}
	}
	st, err := s.GetGlossaryCurateState()
	if err != nil {
		return CacheSampleCursor{}, err
	}
	createdAt := st.LastCacheCreatedAt
	if createdAt < 0 {
		createdAt = 0
	}
	return CacheSampleCursor{CreatedAt: createdAt}, nil
}

// SetGlossaryCursor persists the composite curation cursor in store_meta.
func (s *Store) SetGlossaryCursor(cursor CacheSampleCursor) error {
	cur := cloneCacheSampleCursor(cursor)
	if cur.CreatedAt < 0 {
		cur.CreatedAt = 0
	}
	raw, err := json.Marshal(cur)
	if err != nil {
		return err
	}
	return s.SetMeta(glossaryCurateCursorMetaKey, string(raw))
}

// ReadNewCacheSamplesPage reads up to limit cache entries strictly after cursor using
// composite ordering (created_at, base_k, scope) so entries sharing the same millisecond
// are never skipped. When cloudOnly is true, local cache entries are excluded.
// Performs zero DB writes.
func (s *Store) ReadNewCacheSamplesPage(ctx context.Context, cursor CacheSampleCursor, targetLang string, limit int, cloudOnly bool) ([]CacheSample, CacheSampleCursor, error) {
	if ctx != nil && ctx.Err() != nil {
		return nil, cursor, ctx.Err()
	}
	if limit <= 0 {
		limit = 500
	}
	lang := NormalizeTargetLang(targetLang)
	cloudFilter := ""
	if cloudOnly {
		cloudFilter = ` AND mc.channel != 'local' AND mc.scope NOT LIKE 'local:%'`
	}
	var (
		rows *sql.Rows
		err  error
	)
	if len(cursor.BaseK) == 0 && cursor.Scope == "" {
		rows, err = s.readDB.Query(
			`SELECT mc.block_id, mc.slot, mc.created_at, mc.base_k, mc.scope
			 FROM model_cache mc
			 WHERE mc.created_at > ?`+cloudFilter+`
			 ORDER BY mc.created_at ASC, mc.base_k ASC, mc.scope ASC
			 LIMIT ?`,
			cursor.CreatedAt, limit,
		)
	} else {
		rows, err = s.readDB.Query(
			`SELECT mc.block_id, mc.slot, mc.created_at, mc.base_k, mc.scope
			 FROM model_cache mc
			 WHERE (mc.created_at > ? OR (mc.created_at = ? AND (mc.base_k > ? OR (mc.base_k = ? AND mc.scope > ?))))`+cloudFilter+`
			 ORDER BY mc.created_at ASC, mc.base_k ASC, mc.scope ASC
			 LIMIT ?`,
			cursor.CreatedAt, cursor.CreatedAt, cursor.BaseK, cursor.BaseK, cursor.Scope, limit,
		)
	}
	if err != nil {
		return nil, cursor, err
	}
	type ref struct {
		blockID   string
		slot      int
		createdAt int64
		baseK     []byte
		scope     string
	}
	var refs []ref
	for rows.Next() {
		var r ref
		var rawBaseK []byte
		if err := rows.Scan(&r.blockID, &r.slot, &r.createdAt, &rawBaseK, &r.scope); err != nil {
			_ = rows.Close()
			return nil, cursor, err
		}
		if len(rawBaseK) > 0 {
			r.baseK = make([]byte, len(rawBaseK))
			copy(r.baseK, rawBaseK)
		}
		refs = append(refs, r)
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, cursor, err
	}
	if len(refs) == 0 {
		return nil, cursor, nil
	}
	last := refs[len(refs)-1]
	nextCursor := CacheSampleCursor{
		CreatedAt: last.createdAt,
		BaseK:     last.baseK,
		Scope:     last.scope,
	}
	samples := make([]CacheSample, 0, len(refs))
	for _, r := range refs {
		rec, ok := s.readBlockRecord(r.blockID, r.slot)
		if !ok || strings.TrimSpace(rec.Source) == "" {
			continue
		}
		if rec.TargetLang != "" && NormalizeTargetLang(rec.TargetLang) != lang {
			continue
		}
		samples = append(samples, CacheSample{
			Source:      rec.Source,
			Translation: rec.Translation,
			TargetLang:  lang,
			CreatedAt:   r.createdAt,
		})
	}
	return samples, nextCursor, nil
}

// ReadNewCacheSamples returns up to limit cache entries strictly newer than sinceCreatedAt
// (along with the maximum created_at seen). Performs zero DB writes.
func (s *Store) ReadNewCacheSamples(sinceCreatedAt int64, targetLang string, limit int) ([]CacheSample, int64, error) {
	if limit <= 0 {
		limit = 500
	}
	lang := NormalizeTargetLang(targetLang)
	rows, err := s.readDB.Query(
		`SELECT block_id, slot, created_at FROM model_cache WHERE created_at > ? ORDER BY created_at ASC LIMIT ?`,
		sinceCreatedAt, limit,
	)
	if err != nil {
		return nil, sinceCreatedAt, err
	}
	type ref struct {
		blockID   string
		slot      int
		createdAt int64
	}
	var refs []ref
	maxCreated := sinceCreatedAt
	for rows.Next() {
		var r ref
		if err := rows.Scan(&r.blockID, &r.slot, &r.createdAt); err != nil {
			_ = rows.Close()
			return nil, sinceCreatedAt, err
		}
		refs = append(refs, r)
		if r.createdAt > maxCreated {
			maxCreated = r.createdAt
		}
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return nil, sinceCreatedAt, err
	}
	if len(refs) == 0 {
		return nil, sinceCreatedAt, nil
	}
	samples := make([]CacheSample, 0, len(refs))
	for _, r := range refs {
		rec, ok := s.readBlockRecord(r.blockID, r.slot)
		if !ok || strings.TrimSpace(rec.Source) == "" {
			continue
		}
		if rec.TargetLang != "" && NormalizeTargetLang(rec.TargetLang) != lang {
			continue
		}
		samples = append(samples, CacheSample{
			Source:      rec.Source,
			Translation: rec.Translation,
			TargetLang:  lang,
			CreatedAt:   r.createdAt,
		})
	}
	return samples, maxCreated, nil
}
