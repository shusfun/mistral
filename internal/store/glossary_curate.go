package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

func (s *Store) ImportSeedGlossary(targetLang string, items []CurateItemDecision) (added, skippedManual, skippedLimit, skippedInvalid int, err error) {
	lang := NormalizeTargetLang(targetLang)
	now := time.Now().UnixMilli()

	tx, err := s.db.Begin()
	if err != nil {
		return 0, 0, 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var curCount int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM glossary_entries WHERE status != 'rejected'`).Scan(&curCount); err != nil {
		return 0, 0, 0, 0, err
	}

	seen := make(map[string]bool, len(items))
	for _, it := range items {
		en := clipRunes(strings.Join(strings.Fields(strings.TrimSpace(it.EN)), " "), MaxGlossaryTermRunes)
		enNorm := NormalizeGlossaryTerm(en)
		trans := clipRunes(strings.ReplaceAll(strings.ReplaceAll(it.Translation, "\r", " "), "\n", " "), MaxGlossaryTransRunes)
		if it.KeepOriginal {
			trans = ""
		}
		if en == "" || enNorm == "" || (!it.KeepOriginal && trans == "") || seen[enNorm] {
			skippedInvalid++
			continue
		}
		seen[enNorm] = true

		var existingID int64
		var existingSource, existingStatus string
		scanErr := tx.QueryRow(`SELECT id, source, status FROM glossary_entries WHERE en_norm = ? AND target_lang = ?`, enNorm, lang).Scan(&existingID, &existingSource, &existingStatus)
		if scanErr == nil {
			if existingSource == "manual" {
				skippedManual++
				continue
			}
			// Keep existing active/pending non-manual entries untouched if already same? Update seed/pending safely.
			if existingStatus == "active" {
				continue
			}
			keepInt := 0
			if it.KeepOriginal {
				keepInt = 1
			}
			conf := it.Confidence
			if conf <= 0 {
				conf = 0.8
			} else if conf > 1 {
				conf = 1
			}
			examples := cleanGlossaryList(it.Examples, MaxGlossaryExamples, MaxGlossaryExampleRunes)
			if existingStatus == "rejected" {
				if curCount >= MaxGlossaryEntries {
					skippedLimit++
					continue
				}
				curCount++
			}
			if _, err := tx.Exec(
				`UPDATE glossary_entries
				 SET en = ?, translation = ?, keep_original = ?, source = 'seed', status = 'pending',
				     confidence = ?, examples_json = ?, updated_at = ?
				 WHERE id = ?`,
				en, trans, keepInt, conf, encodeStringSliceJSON(examples), now, existingID,
			); err != nil {
				return 0, 0, 0, 0, err
			}
			added++
			continue
		}
		if !errors.Is(scanErr, sql.ErrNoRows) {
			return 0, 0, 0, 0, scanErr
		}
		if curCount >= MaxGlossaryEntries {
			skippedLimit++
			continue
		}
		keepInt := 0
		if it.KeepOriginal {
			keepInt = 1
		}
		conf := it.Confidence
		if conf <= 0 {
			conf = 0.8
		} else if conf > 1 {
			conf = 1
		}
		examples := cleanGlossaryList(it.Examples, MaxGlossaryExamples, MaxGlossaryExampleRunes)
		if _, err := tx.Exec(
			`INSERT INTO glossary_entries(en, en_norm, target_lang, translation, keep_original, source, status, confidence, examples_json, inconsistent_json, created_at, updated_at)
			 VALUES(?, ?, ?, ?, ?, 'seed', 'pending', ?, ?, '[]', ?, ?)`,
			en, enNorm, lang, trans, keepInt, conf, encodeStringSliceJSON(examples), now, now,
		); err != nil {
			return 0, 0, 0, 0, err
		}
		curCount++
		added++
	}
	if err := tx.Commit(); err != nil {
		return 0, 0, 0, 0, err
	}
	if added > 0 {
		s.dbWrites.Add(1)
	}
	return added, skippedManual, skippedLimit, skippedInvalid, nil
}

func (s *Store) GetGlossaryCurateState() (GlossaryCurateState, error) {
	var st GlossaryCurateState
	err := s.readDB.QueryRow(
		`SELECT last_cache_created_at, last_run_at, daily_day, daily_calls, total_runs FROM glossary_curate_state WHERE id = 1`,
	).Scan(&st.LastCacheCreatedAt, &st.LastRunAt, &st.DailyDay, &st.DailyCalls, &st.TotalRuns)
	if errors.Is(err, sql.ErrNoRows) {
		return GlossaryCurateState{}, nil
	}
	return st, err
}

func (s *Store) RecordGlossaryBatchMeta(operationID, targetLang, status, reason string, callsUsed int, day string, cursorMS int64) (string, error) {
	return s.RecordGlossaryBatchMetaWithModel(operationID, targetLang, status, reason, callsUsed, cursorMS, day, "", "", "")
}

func (s *Store) RecordGlossaryBatchMetaWithModel(operationID, targetLang, status, reason string, callsUsed int, cursorMS int64, day string, channelID, channelLabel, model string) (string, error) {
	now := time.Now().UnixMilli()
	batchID := newBatchID()
	tx, err := s.db.Begin()
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec(
		`INSERT INTO glossary_batches(id, operation_id, target_lang, calls_used, status, reason, channel_id, channel_label, model, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		batchID, operationID, NormalizeTargetLang(targetLang), callsUsed, status, clipRunes(reason, 120),
		strings.TrimSpace(channelID), strings.TrimSpace(channelLabel), strings.TrimSpace(model), now,
	); err != nil {
		return "", err
	}
	cursorVal := cursorMS
	if cursorVal < 0 {
		cursorVal = 0
	}
	totalInc := 0
	if callsUsed > 0 || cursorVal > 0 {
		totalInc = 1
	}
	if _, err := tx.Exec(
		`INSERT INTO glossary_curate_state(id, last_cache_created_at, last_run_at, daily_day, daily_calls, total_runs)
		 VALUES(1, ?, ?, ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET
		   last_cache_created_at = CASE WHEN excluded.last_cache_created_at > 0 THEN MAX(last_cache_created_at, excluded.last_cache_created_at) ELSE last_cache_created_at END,
		   last_run_at = excluded.last_run_at,
		   daily_calls = CASE
		     WHEN excluded.daily_day = '' THEN daily_calls
		     WHEN daily_day = excluded.daily_day THEN daily_calls + excluded.daily_calls
		     ELSE excluded.daily_calls
		   END,
		   daily_day = CASE WHEN excluded.daily_day = '' THEN daily_day ELSE excluded.daily_day END,
		   total_runs = total_runs + excluded.total_runs`,
		cursorVal, now, strings.TrimSpace(day), callsUsed, totalInc,
	); err != nil {
		return "", err
	}
	if err := pruneGlossaryRejectedAndBatchesTx(tx); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	s.dbWrites.Add(1)
	return batchID, nil
}

func (s *Store) ListGlossaryBatches(limit int) ([]GlossaryBatch, error) {
	if limit <= 0 || limit > MaxGlossaryBatches {
		limit = 30
	}
	rows, err := s.readDB.Query(
		`SELECT id, operation_id, target_lang, added_count, updated_count, pending_count, rejected_count, calls_used, status, reason, channel_id, channel_label, model, created_at, undone_at
		 FROM glossary_batches ORDER BY created_at DESC LIMIT ?`, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]GlossaryBatch, 0)
	for rows.Next() {
		var b GlossaryBatch
		var undone sql.NullInt64
		if err := rows.Scan(
			&b.ID, &b.OperationID, &b.TargetLang, &b.AddedCount, &b.UpdatedCount,
			&b.PendingCount, &b.RejectedCount, &b.CallsUsed, &b.Status, &b.Reason,
			&b.ChannelID, &b.ChannelLabel, &b.Model,
			&b.CreatedAt, &undone,
		); err != nil {
			return nil, err
		}
		if undone.Valid {
			v := undone.Int64
			b.UndoneAt = &v
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

func (s *Store) ApplyCurateBatch(_ context.Context, in CurateBatchInput) (CurateBatchResult, error) {
	lang := NormalizeTargetLang(in.TargetLang)
	now := time.Now().UnixMilli()
	batchID := newBatchID()
	confMin := in.ConfidenceMin
	if confMin <= 0 {
		if in.AutoAdoptMode == "auto" {
			confMin = 0.75
		} else {
			confMin = 0.85
		}
	}

	tx, err := s.db.Begin()
	if err != nil {
		return CurateBatchResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var curCount int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM glossary_entries WHERE status != 'rejected'`).Scan(&curCount); err != nil {
		return CurateBatchResult{}, err
	}

	var res CurateBatchResult
	res.BatchID = batchID

	type changeRow struct {
		entryID    int64
		enNorm     string
		action     string
		beforeJSON sql.NullString
		afterJSON  string
	}
	var changes []changeRow

	seen := make(map[string]bool, len(in.Items))
	for _, it := range in.Items {
		en := clipRunes(strings.Join(strings.Fields(strings.TrimSpace(it.EN)), " "), MaxGlossaryTermRunes)
		enNorm := NormalizeGlossaryTerm(en)
		trans := clipRunes(strings.ReplaceAll(strings.ReplaceAll(it.Translation, "\r", " "), "\n", " "), MaxGlossaryTransRunes)
		if it.KeepOriginal {
			trans = ""
		}
		if en == "" || enNorm == "" || (!it.KeepOriginal && trans == "") || seen[enNorm] {
			continue
		}
		seen[enNorm] = true
		conf := it.Confidence
		if conf < 0 {
			conf = 0
		} else if conf > 1 {
			conf = 1
		}
		status := "pending"
		if in.AutoAdoptMode == "auto" {
			if conf < confMin {
				// Auto mode skips low-confidence entries instead of piling them into pending.
				continue
			}
			status = "active"
		} else if in.AutoAdoptMode != "all_pending" && conf >= confMin {
			status = "active"
		}
		keepInt := 0
		if it.KeepOriginal {
			keepInt = 1
		}
		examples := cleanGlossaryList(it.Examples, MaxGlossaryExamples, MaxGlossaryExampleRunes)
		inconsistent := cleanGlossaryList(it.Inconsistent, MaxGlossaryInconsistent, MaxGlossaryTransRunes)

		existing, findErr := scanGlossaryEntry(tx.QueryRow(
			`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE en_norm = ? AND target_lang = ?`,
			enNorm, lang,
		))
		if findErr == nil {
			// Manual and rejected entries are never touched by auto curation.
			if existing.Source == "manual" || existing.Status == "rejected" {
				continue
			}
			sameMeaning := existing.KeepOriginal == it.KeepOriginal && existing.Translation == trans
			if sameMeaning && !(in.AutoAdoptMode == "auto" && existing.Status == "pending" && status == "active") {
				continue
			}
			// Existing active auto entry: only update when confidence >= 0.9 and meaning differs.
			if existing.Status == "active" && conf < 0.9 {
				continue
			}
			beforeB, err := json.Marshal(existing)
			if err != nil {
				return CurateBatchResult{}, err
			}
			if _, err := tx.Exec(
				`UPDATE glossary_entries
				 SET en = ?, translation = ?, keep_original = ?, status = ?, confidence = ?,
				     examples_json = ?, inconsistent_json = ?, updated_at = ?
				 WHERE id = ?`,
				en, trans, keepInt, status, conf,
				encodeStringSliceJSON(examples), encodeStringSliceJSON(inconsistent), now, existing.ID,
			); err != nil {
				return CurateBatchResult{}, err
			}
			after, err := scanGlossaryEntry(tx.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, existing.ID))
			if err != nil {
				return CurateBatchResult{}, err
			}
			afterB, err := json.Marshal(after)
			if err != nil {
				return CurateBatchResult{}, err
			}
			changes = append(changes, changeRow{
				entryID:    existing.ID,
				enNorm:     enNorm,
				action:     "update",
				beforeJSON: sql.NullString{String: string(beforeB), Valid: true},
				afterJSON:  string(afterB),
			})
			if status == "pending" {
				res.PendingCount++
			} else {
				res.UpdatedCount++
			}
			continue
		}
		if !errors.Is(findErr, sql.ErrNoRows) {
			return CurateBatchResult{}, findErr
		}
		if curCount >= MaxGlossaryEntries {
			continue
		}
		insRes, err := tx.Exec(
			`INSERT INTO glossary_entries(en, en_norm, target_lang, translation, keep_original, source, status, confidence, examples_json, inconsistent_json, created_at, updated_at)
			 VALUES(?, ?, ?, ?, ?, 'auto', ?, ?, ?, ?, ?, ?)`,
			en, enNorm, lang, trans, keepInt, status, conf,
			encodeStringSliceJSON(examples), encodeStringSliceJSON(inconsistent), now, now,
		)
		if err != nil {
			return CurateBatchResult{}, err
		}
		newID, _ := insRes.LastInsertId()
		after, err := scanGlossaryEntry(tx.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, newID))
		if err != nil {
			return CurateBatchResult{}, err
		}
		afterB, err := json.Marshal(after)
		if err != nil {
			return CurateBatchResult{}, err
		}
		changes = append(changes, changeRow{
			entryID:   newID,
			enNorm:    enNorm,
			action:    "add",
			afterJSON: string(afterB),
		})
		curCount++
		if status == "pending" {
			res.PendingCount++
		} else {
			res.AddedCount++
		}
	}

	if _, err := tx.Exec(
		`INSERT INTO glossary_batches(id, operation_id, target_lang, added_count, updated_count, pending_count, calls_used, status, channel_id, channel_label, model, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?)`,
		batchID, in.OperationID, lang, res.AddedCount, res.UpdatedCount, res.PendingCount, in.CallsUsed,
		strings.TrimSpace(in.ChannelID), strings.TrimSpace(in.ChannelLabel), strings.TrimSpace(in.Model), now,
	); err != nil {
		return CurateBatchResult{}, err
	}
	for _, ch := range changes {
		if _, err := tx.Exec(
			`INSERT INTO glossary_changes(batch_id, entry_id, en_norm, target_lang, action, before_json, after_json, created_at)
			 VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
			batchID, ch.entryID, ch.enNorm, lang, ch.action, ch.beforeJSON, ch.afterJSON, now,
		); err != nil {
			return CurateBatchResult{}, err
		}
	}
	effectiveCursorMS := in.CursorMS
	if in.Cursor != nil && in.Cursor.CreatedAt > effectiveCursorMS {
		effectiveCursorMS = in.Cursor.CreatedAt
	}
	if effectiveCursorMS < 0 {
		effectiveCursorMS = 0
	}
	if in.CallsUsed > 0 || effectiveCursorMS > 0 || in.Cursor != nil {
		day := strings.TrimSpace(in.Day)
		if day == "" {
			day = time.Now().Format("2006-01-02")
		}
		if _, err := tx.Exec(
			`INSERT INTO glossary_curate_state(id, last_cache_created_at, last_run_at, daily_day, daily_calls, total_runs)
			 VALUES(1, ?, ?, ?, ?, 1)
			 ON CONFLICT(id) DO UPDATE SET
			   last_cache_created_at = CASE WHEN excluded.last_cache_created_at > 0 THEN MAX(last_cache_created_at, excluded.last_cache_created_at) ELSE last_cache_created_at END,
			   last_run_at = excluded.last_run_at,
			   daily_calls = CASE WHEN daily_day = excluded.daily_day THEN daily_calls + excluded.daily_calls ELSE excluded.daily_calls END,
			   daily_day = excluded.daily_day,
			   total_runs = total_runs + 1`,
			effectiveCursorMS, now, day, in.CallsUsed,
		); err != nil {
			return CurateBatchResult{}, err
		}
		if in.Cursor != nil {
			nextCur := cloneCacheSampleCursor(*in.Cursor)
			if nextCur.CreatedAt < 0 {
				nextCur.CreatedAt = 0
			}
			var existingRaw string
			var hasExisting bool
			if err := tx.QueryRow(`SELECT value FROM store_meta WHERE key = ?`, glossaryCurateCursorMetaKey).Scan(&existingRaw); err == nil {
				hasExisting = true
			}
			var existingCur CacheSampleCursor
			shouldWrite := true
			if hasExisting && json.Unmarshal([]byte(existingRaw), &existingCur) == nil {
				if compareCacheSampleCursor(nextCur, existingCur) <= 0 {
					shouldWrite = false
				}
			}
			if shouldWrite {
				raw, err := json.Marshal(nextCur)
				if err != nil {
					return CurateBatchResult{}, err
				}
				if _, err := tx.Exec(
					`INSERT INTO store_meta(key, value, updated_at) VALUES(?, ?, ?)
					 ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
					glossaryCurateCursorMetaKey, string(raw), now,
				); err != nil {
					return CurateBatchResult{}, err
				}
			}
		} else if effectiveCursorMS > 0 {
			var existingRaw string
			var hasExisting bool
			if err := tx.QueryRow(`SELECT value FROM store_meta WHERE key = ?`, glossaryCurateCursorMetaKey).Scan(&existingRaw); err == nil {
				hasExisting = true
			}
			var existingCur CacheSampleCursor
			shouldWrite := !hasExisting
			if hasExisting {
				if json.Unmarshal([]byte(existingRaw), &existingCur) != nil || effectiveCursorMS > existingCur.CreatedAt {
					shouldWrite = true
				}
			}
			if shouldWrite {
				raw, err := json.Marshal(CacheSampleCursor{CreatedAt: effectiveCursorMS})
				if err != nil {
					return CurateBatchResult{}, err
				}
				if _, err := tx.Exec(
					`INSERT INTO store_meta(key, value, updated_at) VALUES(?, ?, ?)
					 ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
					glossaryCurateCursorMetaKey, string(raw), now,
				); err != nil {
					return CurateBatchResult{}, err
				}
			}
		}
	}
	if err := pruneGlossaryRejectedAndBatchesTx(tx); err != nil {
		return CurateBatchResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return CurateBatchResult{}, err
	}
	s.dbWrites.Add(1)
	return res, nil
}
