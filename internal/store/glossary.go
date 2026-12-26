package store

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"
)

const (
	MaxGlossaryEntries      = 2000
	MaxGlossaryRejected     = 2000
	MaxGlossaryBatches      = 100
	MaxGlossaryExamples     = 2
	MaxGlossaryExampleRunes = 240
	MaxGlossaryTermRunes    = 80
	MaxGlossaryTransRunes   = 120
	MaxGlossaryInconsistent = 5
)

var (
	ErrGlossaryLimitReached = errors.New("glossary_limit_reached")
	ErrGlossaryNotFound     = errors.New("glossary_entry_not_found")
	ErrGlossaryTermExists   = errors.New("glossary_term_exists")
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
	ChannelID     string `json:"channel_id,omitempty"`
	ChannelLabel  string `json:"channel_label,omitempty"`
	Model         string `json:"model,omitempty"`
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
	AutoAdoptMode string // "auto" | "high_confidence" | "all_pending"
	ConfidenceMin float64
	CallsUsed     int
	CursorMS      int64
	Cursor        *CacheSampleCursor
	Day           string
	ChannelID     string
	ChannelLabel  string
	Model         string
}

type CurateBatchResult struct {
	BatchID      string
	AddedCount   int
	UpdatedCount int
	PendingCount int
}

type PendingReviewAdoptItem struct {
	ID           int64
	Translation  string
	KeepOriginal bool
	Confidence   float64
}

type PendingReviewBatchInput struct {
	OperationID  string
	TargetLang   string
	Adopt        []PendingReviewAdoptItem
	RejectIDs    []int64
	CallsUsed    int
	Day          string
	ChannelID    string
	ChannelLabel string
	Model        string
}

type PendingReviewBatchResult struct {
	BatchID       string
	AdoptedCount  int
	RejectedCount int
}

type ActiveAuditUpdateItem struct {
	ID           int64
	Translation  string
	KeepOriginal bool
	Confidence   float64
}

type ActiveAuditBatchInput struct {
	OperationID  string
	TargetLang   string
	Update       []ActiveAuditUpdateItem
	RejectIDs    []int64
	CallsUsed    int
	Day          string
	ChannelID    string
	ChannelLabel string
	Model        string
}

type ActiveAuditBatchResult struct {
	BatchID       string
	UpdatedCount  int
	RejectedCount int
}

type CacheSample struct {
	Source      string
	Translation string
	TargetLang  string
	CreatedAt   int64
}

type CacheSampleCursor struct {
	CreatedAt int64  `json:"created_at"`
	BaseK     []byte `json:"base_k,omitempty"`
	Scope     string `json:"scope,omitempty"`
}

const glossaryCurateCursorMetaKey = "glossary_curate_cursor"

func compareCacheSampleCursor(a, b CacheSampleCursor) int {
	if a.CreatedAt < b.CreatedAt {
		return -1
	}
	if a.CreatedAt > b.CreatedAt {
		return 1
	}
	if c := bytes.Compare(a.BaseK, b.BaseK); c != 0 {
		return c
	}
	if a.Scope < b.Scope {
		return -1
	}
	if a.Scope > b.Scope {
		return 1
	}
	return 0
}

func cloneCacheSampleCursor(c CacheSampleCursor) CacheSampleCursor {
	out := CacheSampleCursor{
		CreatedAt: c.CreatedAt,
		Scope:     c.Scope,
	}
	if len(c.BaseK) > 0 {
		out.BaseK = make([]byte, len(c.BaseK))
		copy(out.BaseK, c.BaseK)
	}
	return out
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
	err := s.readDB.QueryRow(`SELECT COUNT(*) FROM glossary_entries WHERE status != 'rejected'`).Scan(&n)
	return n, err
}

// glossaryPendingCountSQL 只走 idx_glossary_source(source, status) 覆盖索引：
// source 用 IN 列全三种取值，status 等值，SQLite 不回表、不扫全表，供 /api/v1/status 高频轮询。
const glossaryPendingCountSQL = `SELECT COUNT(*) FROM glossary_entries INDEXED BY idx_glossary_source WHERE source IN ('manual', 'auto', 'seed') AND status = 'pending'`

// CountGlossaryPending 返回全部目标语言里待确认的术语条数（导航角标用）。
func (s *Store) CountGlossaryPending() (int, error) {
	var n int
	err := s.readDB.QueryRow(glossaryPendingCountSQL).Scan(&n)
	return n, err
}

func (s *Store) LoadActiveGlossary(targetLang string) ([]GlossaryEntry, error) {
	lang := NormalizeTargetLang(targetLang)
	rows, err := s.readDB.Query(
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
	cRows, err := s.readDB.Query(countQuery, countArgs...)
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
	rows, err := s.readDB.Query(query, args...)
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
