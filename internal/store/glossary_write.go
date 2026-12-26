package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

func (s *Store) UpsertGlossaryEntry(in GlossaryUpsert) (GlossaryEntry, error) {
	en := clipRunes(strings.Join(strings.Fields(strings.TrimSpace(in.EN)), " "), MaxGlossaryTermRunes)
	enNorm := NormalizeGlossaryTerm(en)
	if en == "" || enNorm == "" || strings.ContainsAny(en, "\r\n") {
		return GlossaryEntry{}, ErrGlossaryInvalidInput
	}
	lang := NormalizeTargetLang(in.TargetLang)
	trans := clipRunes(strings.ReplaceAll(strings.ReplaceAll(in.Translation, "\r", " "), "\n", " "), MaxGlossaryTransRunes)
	if in.KeepOriginal {
		trans = ""
	}
	if !in.KeepOriginal && trans == "" {
		return GlossaryEntry{}, ErrGlossaryInvalidInput
	}
	source := in.Source
	if !validGlossarySource(source) {
		source = "manual"
	}
	status := in.Status
	if !validGlossaryStatus(status) {
		status = "active"
	}
	conf := in.Confidence
	if conf < 0 {
		conf = 0
	} else if conf > 1 {
		conf = 1
	}
	if source == "manual" && conf == 0 {
		conf = 1.0
	}
	examples := cleanGlossaryList(in.Examples, MaxGlossaryExamples, MaxGlossaryExampleRunes)
	inconsistent := cleanGlossaryList(in.Inconsistent, MaxGlossaryInconsistent, MaxGlossaryTransRunes)
	now := time.Now().UnixMilli()
	keepInt := 0
	if in.KeepOriginal {
		keepInt = 1
	}

	tx, err := s.db.Begin()
	if err != nil {
		return GlossaryEntry{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var existingID int64
	var existingStatus string
	var findErr error
	if in.ID > 0 {
		findErr = tx.QueryRow(`SELECT id, status FROM glossary_entries WHERE id = ?`, in.ID).Scan(&existingID, &existingStatus)
		if errors.Is(findErr, sql.ErrNoRows) {
			return GlossaryEntry{}, ErrGlossaryNotFound
		}
		if findErr != nil {
			return GlossaryEntry{}, findErr
		}
		var conflictID int64
		cErr := tx.QueryRow(
			`SELECT id FROM glossary_entries WHERE en_norm = ? AND target_lang = ? AND id != ?`,
			enNorm, lang, existingID,
		).Scan(&conflictID)
		if cErr == nil {
			return GlossaryEntry{}, ErrGlossaryTermExists
		}
		if !errors.Is(cErr, sql.ErrNoRows) {
			return GlossaryEntry{}, cErr
		}
	} else {
		findErr = tx.QueryRow(`SELECT id, status FROM glossary_entries WHERE en_norm = ? AND target_lang = ?`, enNorm, lang).Scan(&existingID, &existingStatus)
		if findErr != nil && !errors.Is(findErr, sql.ErrNoRows) {
			return GlossaryEntry{}, findErr
		}
	}

	if status != "rejected" && (existingID == 0 || existingStatus == "rejected") {
		var cnt int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM glossary_entries WHERE status != 'rejected'`).Scan(&cnt); err != nil {
			return GlossaryEntry{}, err
		}
		if cnt >= MaxGlossaryEntries {
			return GlossaryEntry{}, ErrGlossaryLimitReached
		}
	}

	var savedID int64
	if existingID > 0 {
		if _, err := tx.Exec(
			`UPDATE glossary_entries
			 SET en = ?, en_norm = ?, target_lang = ?, translation = ?, keep_original = ?,
			     source = ?, status = ?, confidence = ?, examples_json = ?, inconsistent_json = ?, updated_at = ?
			 WHERE id = ?`,
			en, enNorm, lang, trans, keepInt, source, status, conf,
			encodeStringSliceJSON(examples), encodeStringSliceJSON(inconsistent), now, existingID,
		); err != nil {
			if strings.Contains(err.Error(), "UNIQUE constraint failed") {
				return GlossaryEntry{}, ErrGlossaryTermExists
			}
			return GlossaryEntry{}, err
		}
		savedID = existingID
	} else {
		res, err := tx.Exec(
			`INSERT INTO glossary_entries(en, en_norm, target_lang, translation, keep_original, source, status, confidence, examples_json, inconsistent_json, created_at, updated_at)
			 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			en, enNorm, lang, trans, keepInt, source, status, conf,
			encodeStringSliceJSON(examples), encodeStringSliceJSON(inconsistent), now, now,
		)
		if err != nil {
			return GlossaryEntry{}, err
		}
		savedID, err = res.LastInsertId()
		if err != nil {
			return GlossaryEntry{}, err
		}
	}
	entry, err := scanGlossaryEntry(tx.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, savedID))
	if err != nil {
		return GlossaryEntry{}, err
	}
	if err := tx.Commit(); err != nil {
		return GlossaryEntry{}, err
	}
	s.dbWrites.Add(1)
	return entry, nil
}

func deleteGlossaryEntryTx(tx *sql.Tx, id int64) error {
	if id <= 0 {
		return ErrGlossaryNotFound
	}
	res, err := tx.Exec(`DELETE FROM glossary_entries WHERE id = ?`, id)
	if err != nil {
		return err
	}
	aff, _ := res.RowsAffected()
	if aff == 0 {
		return ErrGlossaryNotFound
	}
	return nil
}

func (s *Store) DeleteGlossaryEntry(id int64) error {
	if id <= 0 {
		return ErrGlossaryNotFound
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := deleteGlossaryEntryTx(tx, id); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.dbWrites.Add(1)
	return nil
}

func adoptGlossaryEntryTx(tx *sql.Tx, id int64, now int64) (GlossaryEntry, error) {
	if id <= 0 {
		return GlossaryEntry{}, ErrGlossaryNotFound
	}
	var curStatus string
	if err := tx.QueryRow(`SELECT status FROM glossary_entries WHERE id = ?`, id).Scan(&curStatus); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return GlossaryEntry{}, ErrGlossaryNotFound
		}
		return GlossaryEntry{}, err
	}
	if curStatus == "rejected" {
		var cnt int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM glossary_entries WHERE status != 'rejected'`).Scan(&cnt); err != nil {
			return GlossaryEntry{}, err
		}
		if cnt >= MaxGlossaryEntries {
			return GlossaryEntry{}, ErrGlossaryLimitReached
		}
	}
	if _, err := tx.Exec(`UPDATE glossary_entries SET status = 'active', updated_at = ? WHERE id = ?`, now, id); err != nil {
		return GlossaryEntry{}, err
	}
	return scanGlossaryEntry(tx.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, id))
}

func (s *Store) AdoptGlossaryEntry(id int64) (GlossaryEntry, error) {
	now := time.Now().UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		return GlossaryEntry{}, err
	}
	defer func() { _ = tx.Rollback() }()
	entry, err := adoptGlossaryEntryTx(tx, id, now)
	if err != nil {
		return GlossaryEntry{}, err
	}
	if err := tx.Commit(); err != nil {
		return GlossaryEntry{}, err
	}
	s.dbWrites.Add(1)
	return entry, nil
}

func (s *Store) AdoptAllPendingGlossary(targetLang string) (int64, error) {
	now := time.Now().UnixMilli()
	var res sql.Result
	var err error
	if strings.TrimSpace(targetLang) != "" {
		res, err = s.db.Exec(`UPDATE glossary_entries SET status = 'active', updated_at = ? WHERE status = 'pending' AND target_lang = ?`, now, NormalizeTargetLang(targetLang))
	} else {
		res, err = s.db.Exec(`UPDATE glossary_entries SET status = 'active', updated_at = ? WHERE status = 'pending'`, now)
	}
	if err != nil {
		return 0, err
	}
	aff, _ := res.RowsAffected()
	if aff > 0 {
		s.dbWrites.Add(1)
	}
	return aff, nil
}

func rejectGlossaryEntryTx(tx *sql.Tx, id int64, now int64, prune bool) (GlossaryEntry, error) {
	if id <= 0 {
		return GlossaryEntry{}, ErrGlossaryNotFound
	}
	before, err := scanGlossaryEntry(tx.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, id))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return GlossaryEntry{}, ErrGlossaryNotFound
		}
		return GlossaryEntry{}, err
	}
	if _, err := tx.Exec(`UPDATE glossary_entries SET status = 'rejected', updated_at = ? WHERE id = ?`, now, id); err != nil {
		return GlossaryEntry{}, err
	}
	after, err := scanGlossaryEntry(tx.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, id))
	if err != nil {
		return GlossaryEntry{}, err
	}
	batchID := newBatchID()
	beforeJSON, err := json.Marshal(before)
	if err != nil {
		return GlossaryEntry{}, err
	}
	afterJSON, err := json.Marshal(after)
	if err != nil {
		return GlossaryEntry{}, err
	}
	if _, err := tx.Exec(
		`INSERT INTO glossary_batches(id, operation_id, target_lang, rejected_count, status, created_at)
		 VALUES(?, '', ?, 1, 'done', ?)`,
		batchID, after.TargetLang, now,
	); err != nil {
		return GlossaryEntry{}, err
	}
	if _, err := tx.Exec(
		`INSERT INTO glossary_changes(batch_id, entry_id, en_norm, target_lang, action, before_json, after_json, created_at)
		 VALUES(?, ?, ?, ?, 'reject', ?, ?, ?)`,
		batchID, after.ID, after.ENNorm, after.TargetLang, string(beforeJSON), string(afterJSON), now,
	); err != nil {
		return GlossaryEntry{}, err
	}
	if prune {
		if err := pruneGlossaryRejectedAndBatchesTx(tx); err != nil {
			return GlossaryEntry{}, err
		}
	}
	return after, nil
}

func (s *Store) RejectGlossaryEntry(id int64) (GlossaryEntry, error) {
	now := time.Now().UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		return GlossaryEntry{}, err
	}
	defer func() { _ = tx.Rollback() }()
	after, err := rejectGlossaryEntryTx(tx, id, now, true)
	if err != nil {
		return GlossaryEntry{}, err
	}
	if err := tx.Commit(); err != nil {
		return GlossaryEntry{}, err
	}
	s.dbWrites.Add(1)
	return after, nil
}

// BatchFailure describes a single glossary ID that failed inside BatchGlossary.
type BatchFailure struct {
	ID   int64  `json:"id"`
	Code string `json:"code"`
}

// BatchGlossary applies adopt/reject/delete to ids inside a single SQLite transaction.
// Missing entries are recorded in failed ("glossary_entry_not_found") without rolling back others.
// If every entry fails (done == 0), the transaction is rolled back and no write is committed.
func (s *Store) BatchGlossary(ids []int64, action string) (done int, failed []BatchFailure, err error) {
	failed = make([]BatchFailure, 0)
	if action != "adopt" && action != "reject" && action != "delete" {
		return 0, failed, ErrGlossaryInvalidInput
	}
	if len(ids) == 0 {
		return 0, failed, nil
	}
	now := time.Now().UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		return 0, failed, err
	}
	defer func() { _ = tx.Rollback() }()

	for _, id := range ids {
		var opErr error
		switch action {
		case "adopt":
			_, opErr = adoptGlossaryEntryTx(tx, id, now)
		case "reject":
			_, opErr = rejectGlossaryEntryTx(tx, id, now, false)
		case "delete":
			opErr = deleteGlossaryEntryTx(tx, id)
		}
		if opErr == nil {
			done++
			continue
		}
		if errors.Is(opErr, ErrGlossaryNotFound) {
			failed = append(failed, BatchFailure{ID: id, Code: "glossary_entry_not_found"})
			continue
		}
		if errors.Is(opErr, ErrGlossaryLimitReached) {
			failed = append(failed, BatchFailure{ID: id, Code: "glossary_limit_reached"})
			continue
		}
		return 0, failed, opErr
	}
	if done == 0 {
		_ = tx.Rollback()
		return 0, failed, nil
	}
	if action == "reject" {
		if err := pruneGlossaryRejectedAndBatchesTx(tx); err != nil {
			return 0, failed, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, failed, err
	}
	s.dbWrites.Add(1)
	return done, failed, nil
}

func (s *Store) RejectAllPendingGlossary(targetLang string) (int64, string, error) {
	now := time.Now().UnixMilli()
	trimmedLang := strings.TrimSpace(targetLang)
	var normLang string
	if trimmedLang != "" {
		normLang = NormalizeTargetLang(trimmedLang)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return 0, "", err
	}
	defer func() { _ = tx.Rollback() }()

	var (
		rows *sql.Rows
	)
	if normLang != "" {
		rows, err = tx.Query(
			`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE status = 'pending' AND target_lang = ? ORDER BY id ASC`,
			normLang,
		)
	} else {
		rows, err = tx.Query(
			`SELECT ` + glossarySelectCols + ` FROM glossary_entries WHERE status = 'pending' ORDER BY id ASC`,
		)
	}
	if err != nil {
		return 0, "", err
	}
	var beforeList []GlossaryEntry
	for rows.Next() {
		e, err := scanGlossaryEntry(rows)
		if err != nil {
			_ = rows.Close()
			return 0, "", err
		}
		beforeList = append(beforeList, e)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, "", err
	}
	_ = rows.Close()

	if len(beforeList) == 0 {
		return 0, "", nil
	}

	if normLang != "" {
		if _, err := tx.Exec(
			`UPDATE glossary_entries SET status = 'rejected', updated_at = ? WHERE status = 'pending' AND target_lang = ?`,
			now, normLang,
		); err != nil {
			return 0, "", err
		}
	} else {
		if _, err := tx.Exec(
			`UPDATE glossary_entries SET status = 'rejected', updated_at = ? WHERE status = 'pending'`,
			now,
		); err != nil {
			return 0, "", err
		}
	}

	batchID := newBatchID()
	batchLang := normLang
	if batchLang == "" {
		batchLang = beforeList[0].TargetLang
	}
	if _, err := tx.Exec(
		`INSERT INTO glossary_batches(id, operation_id, target_lang, rejected_count, status, created_at)
		 VALUES(?, '', ?, ?, 'done', ?)`,
		batchID, batchLang, len(beforeList), now,
	); err != nil {
		return 0, "", err
	}
	for _, before := range beforeList {
		after := before
		after.Status = "rejected"
		after.UpdatedAt = now
		beforeJSON, err := json.Marshal(before)
		if err != nil {
			return 0, "", err
		}
		afterJSON, err := json.Marshal(after)
		if err != nil {
			return 0, "", err
		}
		if _, err := tx.Exec(
			`INSERT INTO glossary_changes(batch_id, entry_id, en_norm, target_lang, action, before_json, after_json, created_at)
			 VALUES(?, ?, ?, ?, 'reject', ?, ?, ?)`,
			batchID, before.ID, before.ENNorm, before.TargetLang, string(beforeJSON), string(afterJSON), now,
		); err != nil {
			return 0, "", err
		}
	}
	if err := pruneGlossaryRejectedAndBatchesTx(tx); err != nil {
		return 0, "", err
	}
	if err := tx.Commit(); err != nil {
		return 0, "", err
	}
	s.dbWrites.Add(1)
	return int64(len(beforeList)), batchID, nil
}

func pruneGlossaryRejectedAndBatchesTx(tx *sql.Tx) error {
	if _, err := tx.Exec(
		`DELETE FROM glossary_entries WHERE id IN (
			SELECT id FROM glossary_entries WHERE status = 'rejected'
			ORDER BY updated_at DESC, id DESC LIMIT -1 OFFSET ?
		)`, MaxGlossaryRejected,
	); err != nil {
		return err
	}
	if _, err := tx.Exec(
		`DELETE FROM glossary_batches WHERE id IN (
			SELECT id FROM glossary_batches ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?
		)`, MaxGlossaryBatches,
	); err != nil {
		return err
	}
	if _, err := tx.Exec(
		`DELETE FROM glossary_changes WHERE batch_id NOT IN (SELECT id FROM glossary_batches)`,
	); err != nil {
		return err
	}
	return nil
}
