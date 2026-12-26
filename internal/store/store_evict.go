package store

import (
	"database/sql"
	"sort"
	"strings"
)

func (s *Store) TrimModelCache(incomingBytes int64) error {
	s.flushMu.Lock()
	defer s.flushMu.Unlock()
	return s.trimModelCacheLocked(incomingBytes)
}

func (s *Store) trimModelCacheLocked(incomingBytes int64) error {
	s.mu.Lock()
	budget := s.budgetBytes
	dirtyCopy := make(map[string]int64, len(s.dirtyUsed))
	for bid, u := range s.dirtyUsed {
		dirtyCopy[bid] = u
	}
	s.mu.Unlock()

	used := s.modelBytes.Load()
	if used+incomingBytes <= budget {
		return nil
	}

	rows, err := s.readDB.Query(`SELECT block_id, bytes, used_seq FROM model_blocks ORDER BY used_seq ASC, seq ASC`)
	if err != nil {
		return err
	}
	type candidate struct {
		blockID string
		bytes   int64
		usedSeq int64
		seqIdx  int
	}
	var all []candidate
	for rows.Next() {
		var c candidate
		if rows.Scan(&c.blockID, &c.bytes, &c.usedSeq) == nil {
			if d, ok := dirtyCopy[c.blockID]; ok && d > c.usedSeq {
				c.usedSeq = d
			}
			c.seqIdx = len(all)
			all = append(all, c)
		}
	}
	_ = rows.Close()
	sort.Slice(all, func(i, j int) bool {
		if all[i].usedSeq != all[j].usedSeq {
			return all[i].usedSeq < all[j].usedSeq
		}
		return all[i].seqIdx < all[j].seqIdx
	})
	var victims []candidate
	cur := used
	for _, c := range all {
		victims = append(victims, c)
		cur -= c.bytes
		if cur+incomingBytes <= budget {
			break
		}
	}
	if len(victims) == 0 {
		return nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	for _, v := range victims {
		if _, err := tx.Exec(`DELETE FROM model_cache WHERE block_id = ?`, v.blockID); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.Exec(`DELETE FROM model_cache_norm WHERE block_id = ?`, v.blockID); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.Exec(`DELETE FROM cache_templates WHERE block_id = ? AND channel != 'pack'`, v.blockID); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.Exec(`DELETE FROM model_blocks WHERE block_id = ?`, v.blockID); err != nil {
			_ = tx.Rollback()
			return err
		}
		deleteUnreferencedBlockTx(tx, s.decoded, v.blockID)
	}
	var evictedBytes int64
	for _, v := range victims {
		evictedBytes += v.bytes
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.addModelBytes(-evictedBytes)
	s.dbWrites.Add(1)
	s.mu.Lock()
	for _, v := range victims {
		delete(s.dirtyUsed, v.blockID)
	}
	s.mu.Unlock()
	s.hot.Clear()
	return nil
}

func (s *Store) ClearModelCache() error {
	s.flushMu.Lock()
	defer s.flushMu.Unlock()
	return s.clearModelCacheLocked()
}

func (s *Store) clearModelCacheLocked() error {
	s.mu.Lock()
	s.pending = make(map[string]pendingModelItem)
	s.pendingNorm = make(map[string]pendingNormItem)
	s.pendingNormByKey = make(map[string]map[string]pendingNormItem)
	s.pendingTpl = make(map[string]pendingTplItem)
	s.pendingTplByKey = make(map[string]map[string]pendingTplItem)
	s.pendingBytes = 0
	s.dirtyUsed = make(map[string]int64)
	s.cacheStats = make(map[string]*scopeCounter)
	s.writeError = ""
	s.mu.Unlock()
	s.hot.Clear()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT block_id FROM model_blocks`)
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
	if _, err := tx.Exec(`DELETE FROM model_cache`); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM model_cache_norm`); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM cache_templates WHERE channel != 'pack'`); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM model_blocks`); err != nil {
		_ = tx.Rollback()
		return err
	}
	for _, bid := range blockIDs {
		deleteUnreferencedBlockTx(tx, s.decoded, bid)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.modelBytes.Store(0)
	s.dbWrites.Add(1)
	return nil
}

func cleanupOrphanModelBlocksTx(tx *sql.Tx, decoded *ByteLRU[*decodedBlock], candidates map[string]bool) ([]string, int64, error) {
	if len(candidates) == 0 {
		return nil, 0, nil
	}
	ids := make([]string, 0, len(candidates))
	for bid := range candidates {
		if bid != "" {
			ids = append(ids, bid)
		}
	}
	if len(ids) == 0 {
		return nil, 0, nil
	}
	sort.Strings(ids)
	var orphans []string
	var freedBytes int64
	const chunkSize = 200
	for start := 0; start < len(ids); start += chunkSize {
		end := start + chunkSize
		if end > len(ids) {
			end = len(ids)
		}
		chunk := ids[start:end]
		placeholders := make([]string, len(chunk))
		args := make([]any, len(chunk))
		for i, bid := range chunk {
			placeholders[i] = "?"
			args[i] = bid
		}
		inList := strings.Join(placeholders, ",")
		referenced := make(map[string]bool)
		for _, tbl := range []string{"model_cache", "model_cache_norm", "cache_templates"} {
			q := `SELECT DISTINCT block_id FROM ` + tbl + ` WHERE block_id IN (` + inList + `)`
			rows, err := tx.Query(q, args...)
			if err != nil {
				return nil, 0, err
			}
			for rows.Next() {
				var bid string
				if rows.Scan(&bid) == nil && bid != "" {
					referenced[bid] = true
				}
			}
			rErr := rows.Err()
			_ = rows.Close()
			if rErr != nil {
				return nil, 0, rErr
			}
		}
		for _, bid := range chunk {
			if referenced[bid] {
				continue
			}
			var bBytes int64
			_ = tx.QueryRow(`SELECT bytes FROM model_blocks WHERE block_id = ?`, bid).Scan(&bBytes)
			res, err := tx.Exec(`DELETE FROM model_blocks WHERE block_id = ?`, bid)
			if err != nil {
				return nil, 0, err
			}
			if n, _ := res.RowsAffected(); n > 0 {
				freedBytes += bBytes
			}
			orphans = append(orphans, bid)
			deleteUnreferencedBlockTx(tx, decoded, bid)
		}
	}
	return orphans, freedBytes, nil
}

func deleteUnreferencedBlockTx(tx *sql.Tx, decoded *ByteLRU[*decodedBlock], blockID string) {
	if blockID == "" {
		return
	}
	res, err := tx.Exec(`
		DELETE FROM blocks
		WHERE id = ?
		  AND NOT EXISTS (SELECT 1 FROM model_cache WHERE block_id = ?)
		  AND NOT EXISTS (SELECT 1 FROM model_cache_norm WHERE block_id = ?)
		  AND NOT EXISTS (SELECT 1 FROM cache_templates WHERE block_id = ?)
		  AND NOT EXISTS (SELECT 1 FROM pack_rows WHERE block_id = ?)
		  AND NOT EXISTS (SELECT 1 FROM revisions WHERE block_id = ?)`,
		blockID, blockID, blockID, blockID, blockID, blockID,
	)
	if err == nil {
		if n, _ := res.RowsAffected(); n > 0 && decoded != nil {
			decoded.Delete(blockID)
		}
	}
}
