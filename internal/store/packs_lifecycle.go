package store

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"time"
)

type preparedPackTemplate struct {
	tplKey   []byte
	sourceK  []byte
	blockID  string
	slot     int
	transTpl string
}

func (s *Store) preparePackTemplates(id string, root, active int, sourceLang, targetLang string) []preparedPackTemplate {
	if active <= 0 || root <= 0 {
		return nil
	}
	rows, err := s.readDB.Query(
		`SELECT k, block_id, slot, deleted FROM pack_rows
		 WHERE pack = ? AND vfrom >= ? AND vfrom <= ? AND (vto IS NULL OR vto > ?)
		 ORDER BY vfrom DESC`,
		id, root, active, active,
	)
	if err != nil {
		return nil
	}
	type rawRow struct {
		k       []byte
		blockID sql.NullString
		slot    sql.NullInt64
		deleted int
	}
	var raw []rawRow
	seenKeys := make(map[string]bool)
	for rows.Next() {
		var r rawRow
		if rows.Scan(&r.k, &r.blockID, &r.slot, &r.deleted) == nil {
			kh := hex.EncodeToString(r.k)
			if seenKeys[kh] {
				continue
			}
			seenKeys[kh] = true
			raw = append(raw, r)
		}
	}
	_ = rows.Close()

	var out []preparedPackTemplate
	for _, r := range raw {
		if r.deleted != 0 || !r.blockID.Valid || !r.slot.Valid {
			continue
		}
		rec, ok := s.readBlockRecord(r.blockID.String, int(r.slot.Int64))
		if !ok || !s.validator(rec.Source, rec.Translation) {
			continue
		}
		tpl, tt, ok := extractCacheTemplate(rec.Source, rec.Translation)
		if !ok {
			continue
		}
		tk := ModelTemplateKey(tpl, sourceLang, targetLang)
		if tk == nil {
			continue
		}
		out = append(out, preparedPackTemplate{
			tplKey:   tk,
			sourceK:  r.k,
			blockID:  r.blockID.String,
			slot:     int(r.slot.Int64),
			transTpl: tt,
		})
	}
	return out
}

func replacePackTemplatesTx(tx *sql.Tx, packID string, tpls []preparedPackTemplate, now int64) error {
	scope := "pack:" + packID
	if _, err := tx.Exec(`DELETE FROM cache_templates WHERE scope = ? AND channel = 'pack'`, scope); err != nil {
		return err
	}
	for _, pt := range tpls {
		if _, err := tx.Exec(
			`INSERT INTO cache_templates(tpl_k, scope, source_k, channel, trust, block_id, slot, trans_tpl, created_at)
			 VALUES(?, ?, ?, 'pack', ?, ?, ?, ?, ?)
			 ON CONFLICT(tpl_k, scope) DO UPDATE SET source_k=excluded.source_k, trust=excluded.trust, block_id=excluded.block_id, slot=excluded.slot, trans_tpl=excluded.trans_tpl, created_at=excluded.created_at`,
			pt.tplKey, scope, pt.sourceK, string(TemplateTrustPack), pt.blockID, pt.slot, pt.transTpl, now,
		); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) ActivatePack(id string, version int) error {
	var manifestStr string
	var received, entries, root int
	var rawBytes int64
	err := s.readDB.QueryRow(`SELECT root, manifest, received, entries, raw_bytes FROM snapshots WHERE pack = ? AND version = ? AND status = 'staging'`, id, version).
		Scan(&root, &manifestStr, &received, &entries, &rawBytes)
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
	if received != len(m.Blocks) || entries != m.Entries || rawBytes != m.UncompressedBytes {
		return errors.New("INCOMPLETE_IMPORT")
	}
	p, err := s.readPackState(id)
	if err != nil || p == nil || !p.Staging.Valid || int(p.Staging.Int64) != version {
		return errors.New("STAGING_CHANGED")
	}

	packTpls := s.preparePackTemplates(id, root, version, p.SourceLang, p.TargetLang)
	now := time.Now().UnixMilli()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE snapshots SET status = 'ready' WHERE pack = ? AND version = ?`, id, version); err != nil {
		_ = tx.Rollback()
		return err
	}
	var prev any
	if p.Active > 0 {
		prev = p.Active
	}
	if _, err := tx.Exec(`UPDATE packs SET previous = ?, active = ?, root = ?, staging = NULL WHERE id = ?`, prev, version, root, id); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`UPDATE snapshots SET status = 'retired' WHERE pack = ? AND version NOT IN (?, ?) AND status = 'ready'`, id, version, p.Active); err != nil {
		_ = tx.Rollback()
		return err
	}
	if err := replacePackTemplatesTx(tx, id, packTpls, now); err != nil {
		_ = tx.Rollback()
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.invalidateEnabledPacksCache()
	s.hot.Clear()
	return nil
}

func (s *Store) AbortPack(id string) error {
	p, err := s.readPackState(id)
	if err != nil {
		return err
	}
	if p == nil || !p.Staging.Valid {
		return errors.New("NO_STAGED_IMPORT")
	}
	staging := int(p.Staging.Int64)
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT DISTINCT block_id FROM pack_rows WHERE pack = ? AND vfrom = ? AND block_id IS NOT NULL`, id, staging)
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
	if _, err := tx.Exec(`DELETE FROM pack_rows WHERE pack = ? AND vfrom = ?`, id, staging); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`UPDATE pack_rows SET vto = NULL WHERE pack = ? AND vto = ?`, id, staging); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM snapshots WHERE pack = ? AND version = ?`, id, staging); err != nil {
		_ = tx.Rollback()
		return err
	}
	if p.Active == 0 && !p.Previous.Valid {
		if _, err := tx.Exec(`DELETE FROM packs WHERE id = ?`, id); err != nil {
			_ = tx.Rollback()
			return err
		}
	} else {
		if _, err := tx.Exec(`UPDATE packs SET staging = NULL WHERE id = ?`, id); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	for _, bid := range blockIDs {
		deleteUnreferencedBlockTx(tx, s.decoded, bid)
	}
	return tx.Commit()
}

func (s *Store) RollbackPack(id string) (int, error) {
	p, err := s.readPackState(id)
	if err != nil {
		return 0, err
	}
	if p == nil || !p.Previous.Valid || p.Previous.Int64 <= 0 || p.Staging.Valid {
		return 0, errors.New("NO_ROLLBACK_VERSION")
	}
	prevVer := int(p.Previous.Int64)
	var root int
	err = s.readDB.QueryRow(`SELECT root FROM snapshots WHERE pack = ? AND version = ? AND status = 'ready'`, id, prevVer).Scan(&root)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, errors.New("ROLLBACK_VERSION_UNAVAILABLE")
	}
	if err != nil {
		return 0, err
	}
	packTpls := s.preparePackTemplates(id, root, prevVer, p.SourceLang, p.TargetLang)
	now := time.Now().UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	if _, err := tx.Exec(`UPDATE packs SET active = ?, previous = ?, root = ? WHERE id = ?`, prevVer, p.Active, root, id); err != nil {
		_ = tx.Rollback()
		return 0, err
	}
	if err := replacePackTemplatesTx(tx, id, packTpls, now); err != nil {
		_ = tx.Rollback()
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	s.invalidateEnabledPacksCache()
	s.hot.Clear()
	return prevVer, nil
}

func (s *Store) ConfigurePack(id string, enabled *bool, priority *int) error {
	p, err := s.readPackState(id)
	if err != nil {
		return err
	}
	if p == nil {
		return errors.New("PACK_NOT_FOUND")
	}
	en := p.Enabled
	if enabled != nil {
		if *enabled {
			en = 1
		} else {
			en = 0
		}
	}
	prio := p.Priority
	if priority != nil {
		if *priority < -1000 || *priority > 1000 {
			return errors.New("INVALID_PRIORITY")
		}
		prio = *priority
	}
	_, err = s.db.Exec(`UPDATE packs SET enabled = ?, priority = ? WHERE id = ?`, en, prio, id)
	if err == nil {
		s.invalidateEnabledPacksCache()
		s.hot.Clear()
	}
	return err
}

func (s *Store) DeletePack(id string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT DISTINCT block_id FROM pack_rows WHERE pack = ? AND block_id IS NOT NULL`, id)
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
	if _, err := tx.Exec(`DELETE FROM pack_rows WHERE pack = ?`, id); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM snapshots WHERE pack = ?`, id); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM cache_templates WHERE scope = ? AND channel = 'pack'`, "pack:"+id); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM packs WHERE id = ?`, id); err != nil {
		_ = tx.Rollback()
		return err
	}
	for _, bid := range blockIDs {
		deleteUnreferencedBlockTx(tx, s.decoded, bid)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.invalidateEnabledPacksCache()
	s.hot.Clear()
	return nil
}

func (s *Store) ImportPackReader(r io.Reader, sourceURL, traceID string) (*PackManifest, error) {
	br := bufio.NewReaderSize(r, 64*1024)
	magic, _ := br.Peek(2)
	var stream io.Reader = br
	if len(magic) == 2 && magic[0] == 0x1f && magic[1] == 0x8b {
		gr, err := gzip.NewReader(br)
		if err != nil {
			return nil, errors.New("INVALID_PACK_GZIP")
		}
		defer gr.Close()
		stream = gr
	}

	scanner := bufio.NewScanner(stream)
	scanner.Buffer(make([]byte, 64*1024), 8*MiB)
	if !scanner.Scan() {
		return nil, errors.New("INVALID_PACK")
	}
	firstLine := bytes.TrimSpace(scanner.Bytes())
	var header struct {
		Manifest *PackManifest `json:"manifest"`
	}
	if err := json.Unmarshal(firstLine, &header); err != nil || header.Manifest == nil {
		return nil, errors.New("INVALID_PACK")
	}
	manifest := *header.Manifest
	if err := s.StartPack(manifest, sourceURL, traceID); err != nil {
		return nil, err
	}

	cleanupOnErr := func(cause error) (*PackManifest, error) {
		_ = s.AbortPack(manifest.ID)
		return nil, cause
	}

	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var blk struct {
			File string `json:"file"`
			Data string `json:"data"`
		}
		if err := json.Unmarshal(line, &blk); err != nil {
			return cleanupOnErr(errors.New("INVALID_BLOCK"))
		}
		if err := s.AppendPack(manifest.ID, manifest.Version, blk.File, blk.Data); err != nil {
			return cleanupOnErr(err)
		}
	}
	if err := scanner.Err(); err != nil {
		return cleanupOnErr(errors.New("INVALID_PACK"))
	}
	if err := s.ActivatePack(manifest.ID, manifest.Version); err != nil {
		return cleanupOnErr(err)
	}
	return &manifest, nil
}
