package store

import (
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
)

var (
	packIDRe   = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,80}$`)
	packFileRe = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,100}$`)
	shaHexRe   = regexp.MustCompile(`^[a-f0-9]{64}$`)
	langTagRe  = regexp.MustCompile(`^[A-Za-z*-]{1,20}$`)
	tgtLangRe  = regexp.MustCompile(`^[A-Za-z-]{1,20}$`)
)

type PackBlockSpec struct {
	File              string `json:"file"`
	SHA256            string `json:"sha256"`
	Bytes             int64  `json:"bytes"`
	UncompressedBytes int64  `json:"uncompressedBytes"`
	Entries           int    `json:"entries"`
}

type PackManifest struct {
	Format            string          `json:"format"`
	ID                string          `json:"id"`
	Version           int             `json:"version"`
	BaseVersion       *int            `json:"baseVersion"`
	Kind              string          `json:"kind"`
	SourceLang        string          `json:"sourceLang"`
	TargetLang        string          `json:"targetLang"`
	Domain            string          `json:"domain"`
	Entries           int             `json:"entries"`
	UncompressedBytes int64           `json:"uncompressedBytes"`
	Blocks            []PackBlockSpec `json:"blocks"`
}

type PackSummary struct {
	ID         string `json:"id"`
	Active     int    `json:"active"`
	Previous   *int   `json:"previous,omitempty"`
	Root       int    `json:"root"`
	Staging    *int   `json:"staging,omitempty"`
	SourceLang string `json:"source_lang"`
	TargetLang string `json:"target_lang"`
	Domain     string `json:"domain"`
	Enabled    bool   `json:"enabled"`
	Priority   int    `json:"priority"`
	Entries    int    `json:"entries"`
	RawBytes   int64  `json:"raw_bytes"`
	SourceURL  string `json:"source_url,omitempty"`
}

type packState struct {
	ID         string
	Active     int
	Previous   sql.NullInt64
	Root       int
	Staging    sql.NullInt64
	SourceLang string
	TargetLang string
	Domain     string
	Enabled    int
	Priority   int
	SourceURL  string
}

func ValidateManifest(m PackManifest) error {
	if m.Format != "qingyi-pack-v1" || !packIDRe.MatchString(m.ID) {
		return errors.New("INVALID_PACK")
	}
	if m.Version <= 0 || (m.Kind != "full" && m.Kind != "delta") {
		return errors.New("INVALID_VERSION")
	}
	if m.Kind == "full" {
		if m.BaseVersion != nil {
			return errors.New("INVALID_BASE_VERSION")
		}
	} else {
		if m.BaseVersion == nil || *m.BaseVersion <= 0 || *m.BaseVersion >= m.Version {
			return errors.New("INVALID_BASE_VERSION")
		}
	}
	if !langTagRe.MatchString(m.SourceLang) || !tgtLangRe.MatchString(m.TargetLang) || len(m.Domain) == 0 || len(m.Domain) > 100 {
		return errors.New("INVALID_LANGUAGE_DOMAIN")
	}
	if m.Entries < 0 || m.Entries > 100_000_000 || m.UncompressedBytes < 0 {
		return errors.New("INVALID_PACK_SIZE")
	}
	if len(m.Blocks) > 100_000 {
		return errors.New("INVALID_BLOCKS")
	}
	seenFiles := make(map[string]bool, len(m.Blocks))
	var totalEntries int
	var totalRaw int64
	for _, b := range m.Blocks {
		if !packFileRe.MatchString(b.File) || seenFiles[b.File] || !shaHexRe.MatchString(b.SHA256) {
			return errors.New("INVALID_BLOCK")
		}
		if b.Bytes <= 0 || b.Bytes > 2*MiB || b.UncompressedBytes <= 0 || b.UncompressedBytes > MiB || b.Entries <= 0 || b.Entries > 5000 {
			return errors.New("BLOCK_LIMIT")
		}
		seenFiles[b.File] = true
		totalEntries += b.Entries
		totalRaw += b.UncompressedBytes
	}
	if totalEntries != m.Entries || totalRaw != m.UncompressedBytes {
		return errors.New("MANIFEST_TOTAL_MISMATCH")
	}
	return nil
}

func (s *Store) readPackState(id string) (*packState, error) {
	var p packState
	err := s.readDB.QueryRow(`SELECT id, active, previous, root, staging, source_lang, target_lang, domain, enabled, priority, source_url FROM packs WHERE id = ?`, id).
		Scan(&p.ID, &p.Active, &p.Previous, &p.Root, &p.Staging, &p.SourceLang, &p.TargetLang, &p.Domain, &p.Enabled, &p.Priority, &p.SourceURL)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &p, nil
}

func (s *Store) invalidateEnabledPacksCache() {
	s.enabledPacksCache.Store(nil)
}

func (s *Store) enabledPacks() ([]packState, error) {
	if cached := s.enabledPacksCache.Load(); cached != nil {
		return *cached, nil
	}
	rows, err := s.readDB.Query(`SELECT id, active, previous, root, staging, source_lang, target_lang, domain, enabled, priority, source_url FROM packs WHERE enabled = 1 AND active > 0 ORDER BY priority DESC, id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]packState, 0)
	for rows.Next() {
		var p packState
		if err := rows.Scan(&p.ID, &p.Active, &p.Previous, &p.Root, &p.Staging, &p.SourceLang, &p.TargetLang, &p.Domain, &p.Enabled, &p.Priority, &p.SourceURL); err == nil {
			out = append(out, p)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	s.enabledPacksCache.Store(&out)
	return out, nil
}

func (s *Store) ListPacks() ([]PackSummary, error) {
	rows, err := s.readDB.Query(`
		SELECT p.id, p.active, p.previous, p.root, p.staging, p.source_lang, p.target_lang, p.domain, p.enabled, p.priority, p.source_url,
		       COALESCE(sn.entries, 0), COALESCE(sn.raw_bytes, 0)
		FROM packs p
		LEFT JOIN snapshots sn ON sn.pack = p.id AND sn.version = p.active
		ORDER BY p.priority DESC, p.id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PackSummary
	for rows.Next() {
		var item PackSummary
		var prev, staging sql.NullInt64
		var enabled int
		if err := rows.Scan(&item.ID, &item.Active, &prev, &item.Root, &staging, &item.SourceLang, &item.TargetLang, &item.Domain, &enabled, &item.Priority, &item.SourceURL, &item.Entries, &item.RawBytes); err != nil {
			continue
		}
		if prev.Valid && prev.Int64 > 0 {
			v := int(prev.Int64)
			item.Previous = &v
		}
		if staging.Valid && staging.Int64 > 0 {
			v := int(staging.Int64)
			item.Staging = &v
		}
		item.Enabled = enabled != 0
		out = append(out, item)
	}
	return out, nil
}

func (s *Store) StartPack(m PackManifest, sourceURL, traceID string) error {
	if err := ValidateManifest(m); err != nil {
		return err
	}
	p, err := s.readPackState(m.ID)
	if err != nil {
		return err
	}
	if p != nil && p.Staging.Valid {
		return errors.New("IMPORT_ALREADY_STAGED")
	}
	if m.Kind == "delta" {
		if p == nil || m.BaseVersion == nil || p.Active != *m.BaseVersion {
			return errors.New("BASE_VERSION_MISMATCH")
		}
		if p.Previous.Valid && int(p.Previous.Int64) >= p.Active {
			return errors.New("ROLL_FORWARD_OR_FULL_PACK_REQUIRED")
		}
	}
	if p != nil {
		maxVer := p.Active
		if p.Previous.Valid && int(p.Previous.Int64) > maxVer {
			maxVer = int(p.Previous.Int64)
		}
		if m.Version <= maxVer {
			return errors.New("VERSION_NOT_NEWER")
		}
		if p.SourceLang != m.SourceLang || p.TargetLang != m.TargetLang || p.Domain != m.Domain {
			return errors.New("PACK_IDENTITY_CHANGED")
		}
	}
	root := m.Version
	var parent any
	if p != nil && p.Active > 0 {
		parent = p.Active
		if m.Kind == "delta" {
			root = p.Root
		}
	}
	manifestBytes, _ := json.Marshal(m)
	now := time.Now().UnixMilli()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	if p == nil {
		if _, err := tx.Exec(`INSERT INTO packs(id, staging, source_lang, target_lang, domain, source_url) VALUES(?, ?, ?, ?, ?, ?)`,
			m.ID, m.Version, m.SourceLang, m.TargetLang, m.Domain, strings.TrimSpace(sourceURL)); err != nil {
			_ = tx.Rollback()
			return err
		}
	} else {
		urlVal := p.SourceURL
		if strings.TrimSpace(sourceURL) != "" {
			urlVal = strings.TrimSpace(sourceURL)
		}
		if _, err := tx.Exec(`UPDATE packs SET staging = ?, source_url = ? WHERE id = ?`, m.Version, urlVal, m.ID); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	if _, err := tx.Exec(
		`INSERT INTO snapshots(pack, version, root, parent, status, manifest, created_at, trace_id) VALUES(?, ?, ?, ?, 'staging', ?, ?, ?)`,
		m.ID, m.Version, root, parent, string(manifestBytes), now, traceID,
	); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

func (s *Store) AppendPack(id string, version int, file, base64Data string) error {
	var manifestStr string
	var received int
	err := s.readDB.QueryRow(`SELECT manifest, received FROM snapshots WHERE pack = ? AND version = ? AND status = 'staging'`, id, version).Scan(&manifestStr, &received)
	if errors.Is(err, sql.ErrNoRows) {
		return errors.New("NO_STAGED_IMPORT")
	}
	if err != nil {
		return err
	}
	var m PackManifest
	if err := json.Unmarshal([]byte(manifestStr), &m); err != nil {
		return errors.New("INVALID_PACK")
	}
	if received < 0 || received >= len(m.Blocks) || m.Blocks[received].File != file {
		return errors.New("BLOCK_ORDER_MISMATCH")
	}
	expected := m.Blocks[received]
	compressed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(base64Data))
	if err != nil {
		return errors.New("INVALID_BLOCK")
	}
	if int64(len(compressed)) != expected.Bytes || SHA256Hex(compressed) != expected.SHA256 {
		return errors.New("BLOCK_CHECKSUM_MISMATCH")
	}
	raw, err := decompressBlock(compressed, codecGzip, expected.UncompressedBytes)
	if err != nil || int64(len(raw)) != expected.UncompressedBytes {
		return errors.New("BLOCK_SIZE_MISMATCH")
	}
	rows, err := decodeAllRecords(raw)
	if err != nil || len(rows) != expected.Entries {
		return errors.New("BLOCK_ENTRY_MISMATCH")
	}

	keys := make([][]byte, len(rows))
	seenInBlock := make(map[string]bool, len(rows))
	for i, e := range rows {
		if strings.TrimSpace(e.Source) == "" || len(e.Source) > 24000 || (e.Domain != "" && e.Domain != m.Domain) {
			return errors.New("INVALID_PACK_ENTRY")
		}
		if !e.Deleted && !s.validator(e.Source, e.Translation) {
			return errors.New("INVALID_PACK_TRANSLATION")
		}
		k := DictKey(e.Source, m.SourceLang, m.TargetLang, m.Domain)
		kh := hex.EncodeToString(k)
		if seenInBlock[kh] {
			return errors.New("DUPLICATE_PACK_SOURCE")
		}
		seenInBlock[kh] = true
		keys[i] = k
	}

	var changed []int
	for i, e := range rows {
		if m.Kind == "delta" {
			var dup int
			if err := s.readDB.QueryRow(`SELECT 1 FROM pack_rows WHERE pack = ? AND k = ? AND vfrom = ?`, m.ID, keys[i], m.Version).Scan(&dup); err == nil {
				return errors.New("DUPLICATE_PACK_SOURCE")
			}
			var curBlock sql.NullString
			var curSlot sql.NullInt64
			var curDel int
			qErr := s.readDB.QueryRow(
				`SELECT block_id, slot, deleted FROM pack_rows WHERE pack = ? AND k = ? AND vfrom <= ? AND (vto IS NULL OR vto > ?) ORDER BY vfrom DESC LIMIT 1`,
				m.ID, keys[i], *m.BaseVersion, *m.BaseVersion,
			).Scan(&curBlock, &curSlot, &curDel)
			hasCur := qErr == nil
			if e.Deleted {
				if !hasCur || curDel != 0 {
					continue
				}
			} else if hasCur && curDel == 0 && curBlock.Valid && curSlot.Valid {
				if rec, ok := s.readBlockRecord(curBlock.String, int(curSlot.Int64)); ok && rec.Translation == e.Translation {
					continue
				}
			}
		}
		changed = append(changed, i)
	}

	blockID := SHA256Hex(raw)
	codec, packed := compressBlock(raw)
	hasNonDeleted := false
	for _, idx := range changed {
		if !rows[idx].Deleted {
			hasNonDeleted = true
			break
		}
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	if hasNonDeleted {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO blocks(id, codec, raw_bytes, data) VALUES(?, ?, ?, ?)`, blockID, codec, len(raw), packed); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	for _, slot := range changed {
		e := rows[slot]
		if m.Kind == "delta" {
			if _, err := tx.Exec(`UPDATE pack_rows SET vto = ? WHERE pack = ? AND k = ? AND vto IS NULL AND vfrom < ?`, m.Version, m.ID, keys[slot], m.Version); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
		var bid any = blockID
		var sl any = slot
		del := 0
		if e.Deleted {
			bid = nil
			sl = nil
			del = 1
		}
		if _, err := tx.Exec(`INSERT INTO pack_rows(pack, k, vfrom, vto, block_id, slot, deleted) VALUES(?, ?, ?, NULL, ?, ?, ?)`, m.ID, keys[slot], m.Version, bid, sl, del); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	if _, err := tx.Exec(`UPDATE snapshots SET received = received + 1, entries = entries + ?, raw_bytes = raw_bytes + ? WHERE pack = ? AND version = ?`, len(rows), len(raw), m.ID, m.Version); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}
