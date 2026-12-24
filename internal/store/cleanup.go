package store

import (
	"database/sql"
	"errors"
	"strings"
	"time"
)

const badCloudCachePurgeMetaKey = "cloud_bad_cache_purge_version"

// GetMeta reads a persistent metadata value from store_meta.
func (s *Store) GetMeta(key string) (string, bool, error) {
	key = strings.TrimSpace(key)
	if key == "" {
		return "", false, errors.New("invalid_request")
	}
	var value string
	err := s.readDB.QueryRow(`SELECT value FROM store_meta WHERE key = ?`, key).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return value, true, nil
}

// SetMeta writes or updates a persistent metadata value in store_meta.
func (s *Store) SetMeta(key, value string) error {
	key = strings.TrimSpace(key)
	if key == "" {
		return errors.New("invalid_request")
	}
	now := time.Now().UnixMilli()
	_, err := s.db.Exec(
		`INSERT INTO store_meta(key, value, updated_at) VALUES(?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
		key, value, now,
	)
	if err == nil {
		s.dbWrites.Add(1)
	}
	return err
}

// PurgeBadCloudCache performs a one-time, idempotent data repair (H1):
// it scans cloud-scoped model_cache entries once per markerVersion and deletes rows
// for which isBad(source, translation, targetLang) returns true.
// It never scans or modifies local-scoped cache entries, user revisions, or dictionary packs.
// After completion, markerVersion is persisted in store_meta so future startups skip scanning.
func (s *Store) PurgeBadCloudCache(markerVersion string, isBad func(source, translation, targetLang string) bool) (int64, bool, error) {
	markerVersion = strings.TrimSpace(markerVersion)
	if markerVersion == "" || isBad == nil {
		return 0, false, nil
	}
	if cur, ok, err := s.GetMeta(badCloudCachePurgeMetaKey); err != nil {
		return 0, false, err
	} else if ok && cur == markerVersion {
		return 0, false, nil
	}

	s.flushMu.Lock()
	defer s.flushMu.Unlock()

	// Re-check under flushMu to avoid duplicate scans on concurrent callers.
	if cur, ok, err := s.GetMeta(badCloudCachePurgeMetaKey); err != nil {
		return 0, false, err
	} else if ok && cur == markerVersion {
		return 0, false, nil
	}

	type cacheRow struct {
		baseKey []byte
		scope   string
		blockID string
		slot    int
	}
	type cacheVictim struct {
		baseKey []byte
		scope   string
		blockID string
	}

	// Drain each bounded batch before calling readBlockRecord because db.SetMaxOpenConns(1)
	// cannot execute nested queries while rows is open. Keyset pagination on PRIMARY KEY (base_k, scope)
	// keeps memory bounded and strictly advances every iteration.
	const scanBatchSize = 512
	var lastBaseK []byte
	var lastScope string
	hasCursor := false
	var victims []cacheVictim
	for {
		var (
			rows *sql.Rows
			err  error
		)
		if !hasCursor {
			rows, err = s.readDB.Query(
				`SELECT base_k, scope, block_id, slot FROM model_cache
				 WHERE channel = 'cloud' OR scope LIKE 'cloud:%'
				 ORDER BY base_k ASC, scope ASC LIMIT ?`,
				scanBatchSize,
			)
		} else {
			rows, err = s.readDB.Query(
				`SELECT base_k, scope, block_id, slot FROM model_cache
				 WHERE (channel = 'cloud' OR scope LIKE 'cloud:%')
				   AND (base_k > ? OR (base_k = ? AND scope > ?))
				 ORDER BY base_k ASC, scope ASC LIMIT ?`,
				lastBaseK, lastBaseK, lastScope, scanBatchSize,
			)
		}
		if err != nil {
			return 0, false, err
		}
		candidates := make([]cacheRow, 0, scanBatchSize)
		batchRows := 0
		advanced := false
		for rows.Next() {
			batchRows++
			var baseK []byte
			var scope, blockID string
			var slot int
			if scanErr := rows.Scan(&baseK, &scope, &blockID, &slot); scanErr != nil {
				continue
			}
			kCopy := make([]byte, len(baseK))
			copy(kCopy, baseK)
			lastBaseK = kCopy
			lastScope = scope
			hasCursor = true
			advanced = true
			// Never touch local-scoped entries even if channel metadata were skewed.
			if strings.HasPrefix(scope, "local:") {
				continue
			}
			candidates = append(candidates, cacheRow{
				baseKey: kCopy,
				scope:   scope,
				blockID: blockID,
				slot:    slot,
			})
		}
		rowsErr := rows.Err()
		_ = rows.Close()
		if rowsErr != nil {
			return 0, false, rowsErr
		}
		for _, c := range candidates {
			rec, ok := s.readBlockRecord(c.blockID, c.slot)
			if !ok {
				continue
			}
			if isBad(rec.Source, rec.Translation, rec.TargetLang) {
				victims = append(victims, cacheVictim{
					baseKey: c.baseKey,
					scope:   c.scope,
					blockID: c.blockID,
				})
			}
		}
		if batchRows > 0 && !advanced {
			return 0, false, errors.New("purge_scan_no_progress")
		}
		if !advanced || batchRows < scanBatchSize {
			break
		}
	}

	// Also drop any matching unflushed pending cloud entries.
	s.mu.Lock()
	for k, it := range s.pending {
		if it.entry.Channel != "cloud" || strings.HasPrefix(it.entry.Scope, "local:") {
			continue
		}
		if isBad(it.entry.Source, it.entry.Translation, it.entry.TargetLang) {
			s.pendingBytes -= it.bytes
			delete(s.pending, k)
			if pn, ok := s.pendingNorm[it.normCompound]; ok && pn.ownerCompound == k {
				s.deletePendingNormLocked(it.normHex, it.normCompound)
			}
			if pt, ok := s.pendingTpl[it.tplCompound]; ok && pt.ownerCompound == k {
				s.deletePendingTplLocked(it.tplHex, it.tplCompound)
			}
		}
	}
	if s.pendingBytes < 0 {
		s.pendingBytes = 0
	}
	s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return 0, false, err
	}
	var deleted int64
	affectedBlocks := make(map[string]bool)
	affectedBaseScopes := make(map[string]bool)
	for _, v := range victims {
		res, execErr := tx.Exec(`DELETE FROM model_cache WHERE base_k = ? AND scope = ?`, v.baseKey, v.scope)
		if execErr != nil {
			_ = tx.Rollback()
			return 0, false, execErr
		}
		// Derived indexes (normalized match, trusted templates) go with the bad row.
		for _, q := range []string{
			`DELETE FROM model_cache_norm WHERE base_k = ? AND scope = ?`,
			`DELETE FROM cache_templates WHERE source_k = ? AND scope = ?`,
		} {
			if _, execErr := tx.Exec(q, v.baseKey, v.scope); execErr != nil {
				_ = tx.Rollback()
				return 0, false, execErr
			}
		}
		if n, _ := res.RowsAffected(); n > 0 {
			deleted += n
			if v.blockID != "" {
				affectedBlocks[v.blockID] = true
			}
			if base := BaseScopeWithoutGlossary(v.scope); base != "" {
				affectedBaseScopes[base] = true
			}
		}
	}

	orphanModelBlocks, freedBytes, err := cleanupOrphanModelBlocksTx(tx, s.decoded, affectedBlocks)
	if err != nil {
		_ = tx.Rollback()
		return 0, false, err
	}

	var staleStatsScopes []string
	if len(affectedBaseScopes) > 0 {
		sRows, sErr := tx.Query(`SELECT DISTINCT scope FROM model_cache`)
		if sErr == nil {
			aliveBases := make(map[string]bool)
			for sRows.Next() {
				var sc string
				if sRows.Scan(&sc) == nil && sc != "" {
					aliveBases[BaseScopeWithoutGlossary(sc)] = true
				}
			}
			_ = sRows.Close()
			for base := range affectedBaseScopes {
				if !aliveBases[base] {
					staleStatsScopes = append(staleStatsScopes, base)
				}
			}
		}
	}

	now := time.Now().UnixMilli()
	if _, err := tx.Exec(
		`INSERT INTO store_meta(key, value, updated_at) VALUES(?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
		badCloudCachePurgeMetaKey, markerVersion, now,
	); err != nil {
		_ = tx.Rollback()
		return 0, false, err
	}
	if err := tx.Commit(); err != nil {
		return 0, false, err
	}
	if freedBytes > 0 {
		s.addModelBytes(-freedBytes)
	}

	if len(orphanModelBlocks) > 0 || len(staleStatsScopes) > 0 {
		s.mu.Lock()
		for _, bid := range orphanModelBlocks {
			delete(s.dirtyUsed, bid)
		}
		for _, sc := range staleStatsScopes {
			delete(s.cacheStats, sc)
		}
		s.mu.Unlock()
	}
	if deleted > 0 {
		s.hot.Clear()
	}
	s.dbWrites.Add(1)
	return deleted, true, nil
}
