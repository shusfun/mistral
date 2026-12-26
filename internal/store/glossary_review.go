package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

func (s *Store) ApplyPendingReviewBatch(ctx context.Context, in PendingReviewBatchInput) (PendingReviewBatchResult, error) {
	if ctx != nil && ctx.Err() != nil {
		return PendingReviewBatchResult{}, ctx.Err()
	}
	lang := NormalizeTargetLang(in.TargetLang)
	now := time.Now().UnixMilli()
	batchID := newBatchID()

	tx, err := s.db.Begin()
	if err != nil {
		return PendingReviewBatchResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	type changeRow struct {
		entryID    int64
		enNorm     string
		action     string
		beforeJSON string
		afterJSON  string
	}
	var changes []changeRow
	seen := make(map[int64]bool, len(in.Adopt)+len(in.RejectIDs))
	res := PendingReviewBatchResult{BatchID: batchID}

	for _, item := range in.Adopt {
		if item.ID <= 0 || seen[item.ID] {
			continue
		}
		seen[item.ID] = true
		existing, findErr := scanGlossaryEntry(tx.QueryRow(
			`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ? AND target_lang = ?`,
			item.ID, lang,
		))
		if errors.Is(findErr, sql.ErrNoRows) {
			continue
		}
		if findErr != nil {
			return PendingReviewBatchResult{}, findErr
		}
		if existing.Status != "pending" || existing.Source == "manual" {
			continue
		}

		trans := existing.Translation
		keepOriginal := existing.KeepOriginal
		if item.KeepOriginal {
			keepOriginal = true
			trans = ""
		} else if trimmed := strings.TrimSpace(item.Translation); trimmed != "" {
			trans = clipRunes(strings.ReplaceAll(strings.ReplaceAll(trimmed, "\r", " "), "\n", " "), MaxGlossaryTransRunes)
			keepOriginal = false
		}
		keepInt := 0
		if keepOriginal {
			keepInt = 1
		}
		conf := existing.Confidence
		if item.Confidence > 0 && item.Confidence <= 1 {
			conf = item.Confidence
		}

		beforeB, err := json.Marshal(existing)
		if err != nil {
			return PendingReviewBatchResult{}, err
		}
		if _, err := tx.Exec(
			`UPDATE glossary_entries
			 SET translation = ?, keep_original = ?, status = 'active', confidence = ?, updated_at = ?
			 WHERE id = ?`,
			trans, keepInt, conf, now, existing.ID,
		); err != nil {
			return PendingReviewBatchResult{}, err
		}
		after, err := scanGlossaryEntry(tx.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, existing.ID))
		if err != nil {
			return PendingReviewBatchResult{}, err
		}
		afterB, err := json.Marshal(after)
		if err != nil {
			return PendingReviewBatchResult{}, err
		}
		changes = append(changes, changeRow{
			entryID:    existing.ID,
			enNorm:     existing.ENNorm,
			action:     "update",
			beforeJSON: string(beforeB),
			afterJSON:  string(afterB),
		})
		res.AdoptedCount++
	}

	for _, id := range in.RejectIDs {
		if id <= 0 || seen[id] {
			continue
		}
		seen[id] = true
		existing, findErr := scanGlossaryEntry(tx.QueryRow(
			`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ? AND target_lang = ?`,
			id, lang,
		))
		if errors.Is(findErr, sql.ErrNoRows) {
			continue
		}
		if findErr != nil {
			return PendingReviewBatchResult{}, findErr
		}
		if existing.Status != "pending" || existing.Source == "manual" {
			continue
		}
		beforeB, err := json.Marshal(existing)
		if err != nil {
			return PendingReviewBatchResult{}, err
		}
		if _, err := tx.Exec(
			`UPDATE glossary_entries SET status = 'rejected', updated_at = ? WHERE id = ?`,
			now, existing.ID,
		); err != nil {
			return PendingReviewBatchResult{}, err
		}
		after, err := scanGlossaryEntry(tx.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, existing.ID))
		if err != nil {
			return PendingReviewBatchResult{}, err
		}
		afterB, err := json.Marshal(after)
		if err != nil {
			return PendingReviewBatchResult{}, err
		}
		changes = append(changes, changeRow{
			entryID:    existing.ID,
			enNorm:     existing.ENNorm,
			action:     "reject",
			beforeJSON: string(beforeB),
			afterJSON:  string(afterB),
		})
		res.RejectedCount++
	}

	if _, err := tx.Exec(
		`INSERT INTO glossary_batches(id, operation_id, target_lang, added_count, rejected_count, calls_used, status, channel_id, channel_label, model, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?)`,
		batchID, in.OperationID, lang, res.AdoptedCount, res.RejectedCount, in.CallsUsed,
		strings.TrimSpace(in.ChannelID), strings.TrimSpace(in.ChannelLabel), strings.TrimSpace(in.Model), now,
	); err != nil {
		return PendingReviewBatchResult{}, err
	}
	for _, ch := range changes {
		if _, err := tx.Exec(
			`INSERT INTO glossary_changes(batch_id, entry_id, en_norm, target_lang, action, before_json, after_json, created_at)
			 VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
			batchID, ch.entryID, ch.enNorm, lang, ch.action, ch.beforeJSON, ch.afterJSON, now,
		); err != nil {
			return PendingReviewBatchResult{}, err
		}
	}

	day := strings.TrimSpace(in.Day)
	if day == "" && in.CallsUsed > 0 {
		day = time.Now().Format("2006-01-02")
	}
	totalInc := 0
	if in.CallsUsed > 0 {
		totalInc = 1
	}
	if _, err := tx.Exec(
		`INSERT INTO glossary_curate_state(id, last_cache_created_at, last_run_at, daily_day, daily_calls, total_runs)
		 VALUES(1, 0, ?, ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET
		   last_run_at = excluded.last_run_at,
		   daily_calls = CASE
		     WHEN excluded.daily_day = '' THEN daily_calls
		     WHEN daily_day = excluded.daily_day THEN daily_calls + excluded.daily_calls
		     ELSE excluded.daily_calls
		   END,
		   daily_day = CASE WHEN excluded.daily_day = '' THEN daily_day ELSE excluded.daily_day END,
		   total_runs = total_runs + excluded.total_runs`,
		now, day, in.CallsUsed, totalInc,
	); err != nil {
		return PendingReviewBatchResult{}, err
	}
	if err := pruneGlossaryRejectedAndBatchesTx(tx); err != nil {
		return PendingReviewBatchResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return PendingReviewBatchResult{}, err
	}
	s.dbWrites.Add(1)
	return res, nil
}

func (s *Store) ApplyActiveAuditBatch(in ActiveAuditBatchInput) (ActiveAuditBatchResult, error) {
	lang := NormalizeTargetLang(in.TargetLang)
	now := time.Now().UnixMilli()
	batchID := newBatchID()

	tx, err := s.db.Begin()
	if err != nil {
		return ActiveAuditBatchResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	type changeRow struct {
		entryID    int64
		enNorm     string
		action     string
		beforeJSON string
		afterJSON  string
	}
	var changes []changeRow
	seen := make(map[int64]bool, len(in.Update)+len(in.RejectIDs))
	res := ActiveAuditBatchResult{BatchID: batchID}

	for _, item := range in.Update {
		if item.ID <= 0 || seen[item.ID] {
			continue
		}
		var trans string
		keepOriginal := item.KeepOriginal
		if keepOriginal {
			trans = ""
		} else {
			trimmed := strings.TrimSpace(item.Translation)
			if trimmed == "" {
				continue
			}
			trans = clipRunes(strings.ReplaceAll(strings.ReplaceAll(trimmed, "\r", " "), "\n", " "), MaxGlossaryTransRunes)
		}
		seen[item.ID] = true

		existing, findErr := scanGlossaryEntry(tx.QueryRow(
			`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ? AND target_lang = ?`,
			item.ID, lang,
		))
		if errors.Is(findErr, sql.ErrNoRows) {
			continue
		}
		if findErr != nil {
			return ActiveAuditBatchResult{}, findErr
		}
		if existing.Status != "active" || existing.Source != "auto" {
			continue
		}
		keepInt := 0
		if keepOriginal {
			keepInt = 1
		}
		conf := existing.Confidence
		if item.Confidence > 0 && item.Confidence <= 1 {
			conf = item.Confidence
		}
		beforeB, err := json.Marshal(existing)
		if err != nil {
			return ActiveAuditBatchResult{}, err
		}
		if _, err := tx.Exec(
			`UPDATE glossary_entries
			 SET translation = ?, keep_original = ?, confidence = ?, updated_at = ?
			 WHERE id = ? AND status = 'active' AND source = 'auto'`,
			trans, keepInt, conf, now, existing.ID,
		); err != nil {
			return ActiveAuditBatchResult{}, err
		}
		after, err := scanGlossaryEntry(tx.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, existing.ID))
		if err != nil {
			return ActiveAuditBatchResult{}, err
		}
		afterB, err := json.Marshal(after)
		if err != nil {
			return ActiveAuditBatchResult{}, err
		}
		changes = append(changes, changeRow{
			entryID:    existing.ID,
			enNorm:     existing.ENNorm,
			action:     "update",
			beforeJSON: string(beforeB),
			afterJSON:  string(afterB),
		})
		res.UpdatedCount++
	}

	for _, id := range in.RejectIDs {
		if id <= 0 || seen[id] {
			continue
		}
		seen[id] = true
		existing, findErr := scanGlossaryEntry(tx.QueryRow(
			`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ? AND target_lang = ?`,
			id, lang,
		))
		if errors.Is(findErr, sql.ErrNoRows) {
			continue
		}
		if findErr != nil {
			return ActiveAuditBatchResult{}, findErr
		}
		if existing.Status != "active" || existing.Source != "auto" {
			continue
		}
		beforeB, err := json.Marshal(existing)
		if err != nil {
			return ActiveAuditBatchResult{}, err
		}
		if _, err := tx.Exec(
			`UPDATE glossary_entries SET status = 'rejected', updated_at = ? WHERE id = ? AND status = 'active' AND source = 'auto'`,
			now, existing.ID,
		); err != nil {
			return ActiveAuditBatchResult{}, err
		}
		after, err := scanGlossaryEntry(tx.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, existing.ID))
		if err != nil {
			return ActiveAuditBatchResult{}, err
		}
		afterB, err := json.Marshal(after)
		if err != nil {
			return ActiveAuditBatchResult{}, err
		}
		changes = append(changes, changeRow{
			entryID:    existing.ID,
			enNorm:     existing.ENNorm,
			action:     "reject",
			beforeJSON: string(beforeB),
			afterJSON:  string(afterB),
		})
		res.RejectedCount++
	}

	if res.UpdatedCount == 0 && res.RejectedCount == 0 && in.CallsUsed <= 0 {
		return ActiveAuditBatchResult{}, nil
	}

	if _, err := tx.Exec(
		`INSERT INTO glossary_batches(id, operation_id, target_lang, updated_count, rejected_count, calls_used, status, reason, channel_id, channel_label, model, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, 'done', 'audit_active', ?, ?, ?, ?)`,
		batchID, in.OperationID, lang, res.UpdatedCount, res.RejectedCount, in.CallsUsed,
		strings.TrimSpace(in.ChannelID), strings.TrimSpace(in.ChannelLabel), strings.TrimSpace(in.Model), now,
	); err != nil {
		return ActiveAuditBatchResult{}, err
	}
	for _, ch := range changes {
		if _, err := tx.Exec(
			`INSERT INTO glossary_changes(batch_id, entry_id, en_norm, target_lang, action, before_json, after_json, created_at)
			 VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
			batchID, ch.entryID, ch.enNorm, lang, ch.action, ch.beforeJSON, ch.afterJSON, now,
		); err != nil {
			return ActiveAuditBatchResult{}, err
		}
	}

	day := strings.TrimSpace(in.Day)
	if day == "" && in.CallsUsed > 0 {
		day = time.Now().Format("2006-01-02")
	}
	totalInc := 0
	if in.CallsUsed > 0 {
		totalInc = 1
	}
	if _, err := tx.Exec(
		`INSERT INTO glossary_curate_state(id, last_cache_created_at, last_run_at, daily_day, daily_calls, total_runs)
		 VALUES(1, 0, ?, ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET
		   last_run_at = excluded.last_run_at,
		   daily_calls = CASE
		     WHEN excluded.daily_day = '' THEN daily_calls
		     WHEN daily_day = excluded.daily_day THEN daily_calls + excluded.daily_calls
		     ELSE excluded.daily_calls
		   END,
		   daily_day = CASE WHEN excluded.daily_day = '' THEN daily_day ELSE excluded.daily_day END,
		   total_runs = total_runs + excluded.total_runs`,
		now, day, in.CallsUsed, totalInc,
	); err != nil {
		return ActiveAuditBatchResult{}, err
	}
	if err := pruneGlossaryRejectedAndBatchesTx(tx); err != nil {
		return ActiveAuditBatchResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return ActiveAuditBatchResult{}, err
	}
	s.dbWrites.Add(1)
	return res, nil
}
