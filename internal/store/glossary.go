package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	MaxGlossaryEntries       = 2000
	MaxGlossaryRejected      = 2000
	MaxGlossaryBatches       = 100
	MaxGlossaryExamples      = 2
	MaxGlossaryExampleRunes  = 240
	MaxGlossaryTermRunes     = 80
	MaxGlossaryTransRunes    = 120
	MaxGlossaryInconsistent  = 5
)

var (
	ErrGlossaryLimitReached = errors.New("glossary_limit_reached")
	ErrGlossaryNotFound     = errors.New("glossary_entry_not_found")
	ErrGlossaryBatchMissing = errors.New("glossary_batch_not_found")
	ErrGlossaryBatchUndone  = errors.New("glossary_batch_already_undone")
	ErrGlossaryInvalidInput = errors.New("glossary_invalid_entry")
)

type GlossaryEntry struct {
	ID           int64    `json:"id"`
	EN           string   `json:"en"`
	ENNorm       string   `json:"en_norm"`
	TargetLang   string   `json:"target_lang"`
	Translation  string   `json:"translation"`
	KeepOriginal bool     `json:"keep_original"`
	Source       string   `json:"source"` // "manual" | "auto" | "seed"
	Status       string   `json:"status"` // "active" | "pending" | "rejected"
	Confidence   float64  `json:"confidence"`
	Examples     []string `json:"examples"`
	Inconsistent []string `json:"inconsistent_translations,omitempty"`
	CreatedAt    int64    `json:"created_at"`
	UpdatedAt    int64    `json:"updated_at"`
}

type GlossaryFilter struct {
	TargetLang string
	Source     string // ""|"all"|"manual"|"auto"|"seed"|"pending"|"active"|"rejected"|"keep_original"
	Query      string
}

type GlossaryCounts struct {
	Total        int `json:"total"`
	Active       int `json:"active"`
	Pending      int `json:"pending"`
	Manual       int `json:"manual"`
	Auto         int `json:"auto"`
	Seed         int `json:"seed"`
	KeepOriginal int `json:"keep_original"`
}

type GlossaryUpsert struct {
	ID           int64
	EN           string
	TargetLang   string
	Translation  string
	KeepOriginal bool
	Source       string
	Status       string
	Confidence   float64
	Examples     []string
	Inconsistent []string
}

type GlossaryBatch struct {
	ID            string `json:"id"`
	OperationID   string `json:"operation_id,omitempty"`
	TargetLang    string `json:"target_lang"`
	AddedCount    int    `json:"added_count"`
	UpdatedCount  int    `json:"updated_count"`
	PendingCount  int    `json:"pending_count"`
	RejectedCount int    `json:"rejected_count"`
	CallsUsed     int    `json:"calls_used"`
	Status        string `json:"status"` // "done" | "undone" | "skipped" | "failed"
	Reason        string `json:"reason,omitempty"`
	CreatedAt     int64  `json:"created_at"`
	UndoneAt      *int64 `json:"undone_at,omitempty"`
}

type GlossaryCurateState struct {
	LastCacheCreatedAt int64  `json:"last_cache_created_at"`
	LastRunAt          int64  `json:"last_run_at"`
	DailyDay           string `json:"daily_day"`
	DailyCalls         int    `json:"daily_calls"`
	TotalRuns          int    `json:"total_runs"`
}

type CurateItemDecision struct {
	EN           string   `json:"en"`
	Translation  string   `json:"translation"`
	KeepOriginal bool     `json:"keep_original"`
	Confidence   float64  `json:"confidence"`
	Status       string   `json:"status,omitempty"`
	Examples     []string `json:"examples,omitempty"`
	Inconsistent []string `json:"inconsistent_translations,omitempty"`
}

type CurateBatchInput struct {
	OperationID   string
	TargetLang    string
	Items         []CurateItemDecision
	AutoAdoptMode string // "high_confidence" | "all_pending"
	ConfidenceMin float64
	CallsUsed     int
	CursorMS      int64
	Day           string
}

type CurateBatchResult struct {
	BatchID      string
	AddedCount   int
	UpdatedCount int
	PendingCount int
}

type CacheSample struct {
	Source      string
	Translation string
	TargetLang  string
	CreatedAt   int64
}

func NormalizeTargetLang(raw string) string {
	norm := NormalizeLang(raw)
	if norm == "" || norm == "auto" || norm == "*" {
		return "zh-CN"
	}
	return norm
}

func NormalizeGlossaryTerm(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(strings.TrimSpace(s)), " "))
}

func clipRunes(s string, max int) string {
	s = strings.TrimSpace(s)
	if max <= 0 || utf8.RuneCountInString(s) <= max {
		return s
	}
	return string([]rune(s)[:max])
}

func cleanGlossaryList(in []string, maxItems, maxRunes int) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, min(len(in), maxItems))
	for _, raw := range in {
		v := clipRunes(strings.ReplaceAll(strings.ReplaceAll(raw, "\r", " "), "\n", " "), maxRunes)
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
		if len(out) >= maxItems {
			break
		}
	}
	return out
}

func encodeStringSliceJSON(in []string) string {
	if len(in) == 0 {
		return "[]"
	}
	b, err := json.Marshal(in)
	if err != nil {
		return "[]"
	}
	return string(b)
}

func decodeStringSliceJSON(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "[]" {
		return []string{}
	}
	var out []string
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return []string{}
	}
	return out
}

func validGlossarySource(s string) bool {
	return s == "manual" || s == "auto" || s == "seed"
}

func validGlossaryStatus(s string) bool {
	return s == "active" || s == "pending" || s == "rejected"
}

func newBatchID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "gb_" + hex.EncodeToString(b[:])
}

func scanGlossaryEntry(scanner interface{ Scan(dest ...any) error }) (GlossaryEntry, error) {
	var e GlossaryEntry
	var keepInt int
	var exJSON, incJSON string
	if err := scanner.Scan(
		&e.ID, &e.EN, &e.ENNorm, &e.TargetLang, &e.Translation, &keepInt,
		&e.Source, &e.Status, &e.Confidence, &exJSON, &incJSON,
		&e.CreatedAt, &e.UpdatedAt,
	); err != nil {
		return GlossaryEntry{}, err
	}
	e.KeepOriginal = keepInt != 0
	e.Examples = decodeStringSliceJSON(exJSON)
	e.Inconsistent = decodeStringSliceJSON(incJSON)
	return e, nil
}

const glossarySelectCols = `id, en, en_norm, target_lang, translation, keep_original, source, status, confidence, examples_json, inconsistent_json, created_at, updated_at`

func (s *Store) CountGlossaryActiveOrPending() (int, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM glossary_entries WHERE status != 'rejected'`).Scan(&n)
	return n, err
}

func (s *Store) LoadActiveGlossary(targetLang string) ([]GlossaryEntry, error) {
	lang := NormalizeTargetLang(targetLang)
	rows, err := s.db.Query(
		`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE target_lang = ? AND status = 'active' ORDER BY LENGTH(en_norm) DESC, id ASC`,
		lang,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []GlossaryEntry
	for rows.Next() {
		e, err := scanGlossaryEntry(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) ListGlossary(filter GlossaryFilter) ([]GlossaryEntry, GlossaryCounts, error) {
	lang := strings.TrimSpace(filter.TargetLang)
	if lang != "" {
		lang = NormalizeTargetLang(lang)
	}

	var counts GlossaryCounts
	countQuery := `SELECT status, source, keep_original, COUNT(*) FROM glossary_entries`
	var countArgs []any
	if lang != "" {
		countQuery += ` WHERE target_lang = ?`
		countArgs = append(countArgs, lang)
	}
	countQuery += ` GROUP BY status, source, keep_original`
	cRows, err := s.db.Query(countQuery, countArgs...)
	if err != nil {
		return nil, counts, err
	}
	for cRows.Next() {
		var status, source string
		var keepInt, cnt int
		if err := cRows.Scan(&status, &source, &keepInt, &cnt); err != nil {
			_ = cRows.Close()
			return nil, counts, err
		}
		if status == "rejected" {
			continue
		}
		counts.Total += cnt
		if status == "active" {
			counts.Active += cnt
		} else if status == "pending" {
			counts.Pending += cnt
		}
		switch source {
		case "manual":
			counts.Manual += cnt
		case "auto":
			counts.Auto += cnt
		case "seed":
			counts.Seed += cnt
		}
		if keepInt != 0 {
			counts.KeepOriginal += cnt
		}
	}
	_ = cRows.Close()

	var where []string
	var args []any
	if lang != "" {
		where = append(where, `target_lang = ?`)
		args = append(args, lang)
	}
	src := strings.TrimSpace(strings.ToLower(filter.Source))
	switch src {
	case "", "all":
		where = append(where, `status != 'rejected'`)
	case "pending", "active", "rejected":
		where = append(where, `status = ?`)
		args = append(args, src)
	case "manual", "auto", "seed":
		where = append(where, `source = ? AND status != 'rejected'`)
		args = append(args, src)
	case "keep_original":
		where = append(where, `keep_original = 1 AND status != 'rejected'`)
	default:
		where = append(where, `status != 'rejected'`)
	}
	if q := strings.ToLower(strings.TrimSpace(filter.Query)); q != "" {
		like := "%" + q + "%"
		where = append(where, `(LOWER(en) LIKE ? OR LOWER(translation) LIKE ?)`)
		args = append(args, like, like)
	}
	query := `SELECT ` + glossarySelectCols + ` FROM glossary_entries`
	if len(where) > 0 {
		query += ` WHERE ` + strings.Join(where, ` AND `)
	}
	query += ` ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, updated_at DESC, id DESC LIMIT 2000`
	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, counts, err
	}
	defer rows.Close()
	out := make([]GlossaryEntry, 0)
	for rows.Next() {
		e, err := scanGlossaryEntry(rows)
		if err != nil {
			return nil, counts, err
		}
		out = append(out, e)
	}
	return out, counts, rows.Err()
}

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

func (s *Store) DeleteGlossaryEntry(id int64) error {
	if id <= 0 {
		return ErrGlossaryNotFound
	}
	res, err := s.db.Exec(`DELETE FROM glossary_entries WHERE id = ?`, id)
	if err != nil {
		return err
	}
	aff, _ := res.RowsAffected()
	if aff == 0 {
		return ErrGlossaryNotFound
	}
	s.dbWrites.Add(1)
	return nil
}

func (s *Store) AdoptGlossaryEntry(id int64) (GlossaryEntry, error) {
	now := time.Now().UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		return GlossaryEntry{}, err
	}
	defer func() { _ = tx.Rollback() }()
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
	entry, err := scanGlossaryEntry(tx.QueryRow(`SELECT `+glossarySelectCols+` FROM glossary_entries WHERE id = ?`, id))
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

func (s *Store) RejectGlossaryEntry(id int64) (GlossaryEntry, error) {
	now := time.Now().UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		return GlossaryEntry{}, err
	}
	defer func() { _ = tx.Rollback() }()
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
	beforeJSON, _ := json.Marshal(before)
	afterJSON, _ := json.Marshal(after)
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
	if err := pruneGlossaryRejectedAndBatchesTx(tx); err != nil {
		return GlossaryEntry{}, err
	}
	if err := tx.Commit(); err != nil {
		return GlossaryEntry{}, err
	}
	s.dbWrites.Add(1)
	return after, nil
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
			SELECT id FROM glossary_batches ORDER BY created_at DESC LIMIT -1 OFFSET ?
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
	err := s.db.QueryRow(
		`SELECT last_cache_created_at, last_run_at, daily_day, daily_calls, total_runs FROM glossary_curate_state WHERE id = 1`,
	).Scan(&st.LastCacheCreatedAt, &st.LastRunAt, &st.DailyDay, &st.DailyCalls, &st.TotalRuns)
	if errors.Is(err, sql.ErrNoRows) {
		return GlossaryCurateState{}, nil
	}
	return st, err
}

func (s *Store) RecordGlossaryBatchMeta(operationID, targetLang, status, reason string, callsUsed int, day string, cursorMS int64) (string, error) {
	now := time.Now().UnixMilli()
	batchID := newBatchID()
	tx, err := s.db.Begin()
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec(
		`INSERT INTO glossary_batches(id, operation_id, target_lang, calls_used, status, reason, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?)`,
		batchID, operationID, NormalizeTargetLang(targetLang), callsUsed, status, clipRunes(reason, 120), now,
	); err != nil {
		return "", err
	}
	if callsUsed > 0 || cursorMS > 0 {
		if _, err := tx.Exec(
			`INSERT INTO glossary_curate_state(id, last_cache_created_at, last_run_at, daily_day, daily_calls, total_runs)
			 VALUES(1, ?, ?, ?, ?, 1)
			 ON CONFLICT(id) DO UPDATE SET
			   last_cache_created_at = MAX(last_cache_created_at, excluded.last_cache_created_at),
			   last_run_at = excluded.last_run_at,
			   daily_calls = CASE WHEN daily_day = excluded.daily_day THEN daily_calls + excluded.daily_calls ELSE excluded.daily_calls END,
			   daily_day = excluded.daily_day,
			   total_runs = total_runs + 1`,
			cursorMS, now, day, callsUsed,
		); err != nil {
			return "", err
		}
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
	rows, err := s.db.Query(
		`SELECT id, operation_id, target_lang, added_count, updated_count, pending_count, rejected_count, calls_used, status, reason, created_at, undone_at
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
		confMin = 0.85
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
		if in.AutoAdoptMode != "all_pending" && conf >= confMin {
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
			if sameMeaning {
				continue
			}
			// Existing active auto entry: only update when confidence >= 0.9 and meaning differs.
			if existing.Status == "active" && conf < 0.9 {
				continue
			}
			beforeB, _ := json.Marshal(existing)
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
			afterB, _ := json.Marshal(after)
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
		afterB, _ := json.Marshal(after)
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
		`INSERT INTO glossary_batches(id, operation_id, target_lang, added_count, updated_count, pending_count, calls_used, status, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?, 'done', ?)`,
		batchID, in.OperationID, lang, res.AddedCount, res.UpdatedCount, res.PendingCount, in.CallsUsed, now,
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
	if in.CallsUsed > 0 || in.CursorMS > 0 {
		day := in.Day
		if day == "" {
			day = time.Now().Format("2006-01-02")
		}
		if _, err := tx.Exec(
			`INSERT INTO glossary_curate_state(id, last_cache_created_at, last_run_at, daily_day, daily_calls, total_runs)
			 VALUES(1, ?, ?, ?, ?, 1)
			 ON CONFLICT(id) DO UPDATE SET
			   last_cache_created_at = MAX(last_cache_created_at, excluded.last_cache_created_at),
			   last_run_at = excluded.last_run_at,
			   daily_calls = CASE WHEN daily_day = excluded.daily_day THEN daily_calls + excluded.daily_calls ELSE excluded.daily_calls END,
			   daily_day = excluded.daily_day,
			   total_runs = total_runs + 1`,
			in.CursorMS, now, day, in.CallsUsed,
		); err != nil {
			return CurateBatchResult{}, err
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
	if err := tx.QueryRow(`SELECT status FROM glossary_batches WHERE id = ?`, batchID).Scan(&status); err != nil {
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
	_ = rows.Close()

	reverted := 0
	for _, c := range list {
		// Never revert an entry that the user later converted to manual.
		var curSource string
		if err := tx.QueryRow(`SELECT source FROM glossary_entries WHERE id = ?`, c.entryID).Scan(&curSource); err == nil {
			if curSource == "manual" && c.action != "reject" {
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

// ReadNewCacheSamples returns up to limit cache entries strictly newer than sinceCreatedAt
// (along with the maximum created_at seen). Performs zero DB writes.
func (s *Store) ReadNewCacheSamples(sinceCreatedAt int64, targetLang string, limit int) ([]CacheSample, int64, error) {
	if limit <= 0 {
		limit = 500
	}
	lang := NormalizeTargetLang(targetLang)
	rows, err := s.db.Query(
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
