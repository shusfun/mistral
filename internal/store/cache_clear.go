package store

import (
	"context"
	"errors"
	"strings"
)

func (s *Store) MigrateLegacyScopes(mappings []LegacyScopeMapping) (int64, error) {
	if len(mappings) == 0 {
		return 0, nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	var moved int64
	for _, m := range mappings {
		oldSc := strings.TrimSpace(m.OldScope)
		newSc := strings.TrimSpace(m.NewScope)
		if oldSc == "" || newSc == "" || oldSc == newSc {
			continue
		}
		res, err := tx.Exec(
			`INSERT OR IGNORE INTO model_cache(base_k, scope, channel, block_id, slot, created_at)
			 SELECT base_k, ?, channel, block_id, slot, created_at FROM model_cache WHERE scope = ?`,
			newSc, oldSc,
		)
		if err != nil {
			_ = tx.Rollback()
			return 0, err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			moved += n
		}
		if _, err := tx.Exec(`DELETE FROM model_cache WHERE scope = ?`, oldSc); err != nil {
			_ = tx.Rollback()
			return 0, err
		}
		if _, err := tx.Exec(
			`INSERT OR IGNORE INTO model_cache_norm(norm_k, scope, base_k, channel, block_id, slot, created_at)
			 SELECT norm_k, ?, base_k, channel, block_id, slot, created_at FROM model_cache_norm WHERE scope = ?`,
			newSc, oldSc,
		); err != nil {
			_ = tx.Rollback()
			return 0, err
		}
		if _, err := tx.Exec(`DELETE FROM model_cache_norm WHERE scope = ?`, oldSc); err != nil {
			_ = tx.Rollback()
			return 0, err
		}
		if _, err := tx.Exec(
			`INSERT OR IGNORE INTO cache_templates(tpl_k, scope, source_k, channel, trust, block_id, slot, trans_tpl, created_at)
			 SELECT tpl_k, ?, source_k, channel, trust, block_id, slot, trans_tpl, created_at FROM cache_templates WHERE scope = ? AND channel != 'pack'`,
			newSc, oldSc,
		); err != nil {
			_ = tx.Rollback()
			return 0, err
		}
		if _, err := tx.Exec(`DELETE FROM cache_templates WHERE scope = ? AND channel != 'pack'`, oldSc); err != nil {
			_ = tx.Rollback()
			return 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	if moved > 0 {
		s.dbWrites.Add(1)
		s.hot.Clear()
	}
	return moved, nil
}

func (s *Store) ClearCacheByRouteModel(ctx context.Context, routeID, model string) (int64, error) {
	if ctx != nil && ctx.Err() != nil {
		return 0, ctx.Err()
	}
	rid := strings.TrimSpace(routeID)
	mod := strings.TrimSpace(model)
	if rid == "" || mod == "" {
		return 0, errors.New("invalid_clear_target")
	}
	cleared, _, err := s.ClearCache(ClearCacheOpts{RouteID: rid, Model: mod})
	return cleared, err
}

func (s *Store) ClearCache(opts ClearCacheOpts) (int64, bool, error) {
	s.flushMu.Lock()
	defer s.flushMu.Unlock()

	targetScope := strings.TrimSpace(opts.Scope)
	targetRouteID := strings.TrimSpace(opts.RouteID)
	targetModel := strings.TrimSpace(opts.Model)
	hasRouteModel := targetRouteID != "" && targetModel != ""

	setCount := 0
	if opts.All {
		setCount++
	}
	if targetScope != "" {
		setCount++
	}
	if hasRouteModel {
		setCount++
	} else {
		if targetRouteID != "" {
			setCount++
		}
		if targetModel != "" {
			setCount++
		}
	}
	if setCount != 1 {
		return 0, false, errors.New("invalid_clear_target")
	}

	if opts.All {
		var existing int64
		_ = s.db.QueryRow(`SELECT COUNT(*) FROM model_cache`).Scan(&existing)
		if err := s.clearModelCacheLocked(); err != nil {
			return 0, false, err
		}
		if _, err := s.db.Exec(`VACUUM`); err != nil {
			return existing, false, err
		}
		s.dbWrites.Add(1)
		return existing, true, nil
	}

	matchScope := func(sc string) bool {
		if targetScope != "" {
			if extractGlossarySuffix(targetScope) != "" {
				return sc == targetScope
			}
			return sc == targetScope || BaseScopeWithoutGlossary(sc) == targetScope
		}
		if hasRouteModel {
			rid, m := ParseScopeRouteAndModel(sc)
			return rid == targetRouteID && m == targetModel
		}
		if targetRouteID != "" {
			if targetRouteID == "local" {
				return strings.HasPrefix(sc, "local:")
			}
			return strings.HasPrefix(sc, "cloud:"+targetRouteID+":")
		}
		if targetModel != "" {
			_, m := ParseScopeRouteAndModel(sc)
			return m == targetModel
		}
		return false
	}

	// Collect matching scopes from all model cache tables (including derived indexes).
	rows, err := s.db.Query(`
		SELECT DISTINCT scope FROM model_cache
		UNION
		SELECT DISTINCT scope FROM model_cache_norm
		UNION
		SELECT DISTINCT scope FROM cache_templates WHERE channel != 'pack'`)
	if err != nil {
		return 0, false, err
	}
	var targetScopes []string
	for rows.Next() {
		var sc string
		if rows.Scan(&sc) == nil && matchScope(sc) {
			targetScopes = append(targetScopes, sc)
		}
	}
	_ = rows.Close()

	// Clear matching pending entries, cache stats, and in-memory hot LRU.
	s.mu.Lock()
	for k, it := range s.pending {
		if matchScope(it.entry.Scope) {
			s.pendingBytes -= it.bytes
			delete(s.pending, k)
			if it.normCompound != "" {
				if pn, ok := s.pendingNorm[it.normCompound]; ok && pn.ownerCompound == k {
					s.deletePendingNormLocked(it.normHex, it.normCompound)
				}
			}
			if it.tplCompound != "" {
				if pt, ok := s.pendingTpl[it.tplCompound]; ok && pt.ownerCompound == k {
					s.deletePendingTplLocked(it.tplHex, it.tplCompound)
				}
			}
		}
	}
	for sc := range s.cacheStats {
		if matchScope(sc) {
			delete(s.cacheStats, sc)
		}
	}
	if s.pendingBytes < 0 {
		s.pendingBytes = 0
	}
	s.mu.Unlock()
	s.hot.DeleteFunc(func(key string, _ hotCacheEntry) bool {
		if idx := strings.IndexByte(key, '|'); idx >= 0 {
			return matchScope(key[idx+1:])
		}
		return false
	})

	if len(targetScopes) == 0 {
		return 0, false, nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return 0, false, err
	}
	var deleted int64
	affectedBlocks := map[string]bool{}
	for _, sc := range targetScopes {
		for _, bq := range []string{
			`SELECT DISTINCT block_id FROM model_cache WHERE scope = ?`,
			`SELECT DISTINCT block_id FROM model_cache_norm WHERE scope = ?`,
			`SELECT DISTINCT block_id FROM cache_templates WHERE scope = ? AND channel != 'pack'`,
		} {
			bRows, bErr := tx.Query(bq, sc)
			if bErr == nil {
				for bRows.Next() {
					var bid string
					if bRows.Scan(&bid) == nil && bid != "" {
						affectedBlocks[bid] = true
					}
				}
				_ = bRows.Close()
			}
		}
		res, err := tx.Exec(`DELETE FROM model_cache WHERE scope = ?`, sc)
		if err != nil {
			_ = tx.Rollback()
			return 0, false, err
		}
		if _, err := tx.Exec(`DELETE FROM model_cache_norm WHERE scope = ?`, sc); err != nil {
			_ = tx.Rollback()
			return 0, false, err
		}
		if _, err := tx.Exec(`DELETE FROM cache_templates WHERE scope = ? AND channel != 'pack'`, sc); err != nil {
			_ = tx.Rollback()
			return 0, false, err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			deleted += n
		}
	}

	orphanModelBlocks, freedBytes, err := cleanupOrphanModelBlocksTx(tx, s.decoded, affectedBlocks)
	if err != nil {
		_ = tx.Rollback()
		return 0, false, err
	}

	// If clearing a single glossary-suffixed scope emptied its base scope, drop its stats too.
	var staleBaseStat string
	if targetScope != "" {
		base := BaseScopeWithoutGlossary(targetScope)
		if base != targetScope {
			var alive int
			if err := tx.QueryRow(
				`SELECT COUNT(*) FROM model_cache WHERE scope = ? OR (length(scope) = ? AND substr(scope, 1, ?) = ? AND substr(scope, -14) GLOB '-g[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')`,
				base, len(base)+glossaryScopeSuffixLen, len(base), base,
			).Scan(&alive); err == nil && alive == 0 {
				staleBaseStat = base
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return 0, false, err
	}
	if freedBytes > 0 {
		s.addModelBytes(-freedBytes)
	}
	if len(orphanModelBlocks) > 0 || staleBaseStat != "" {
		s.mu.Lock()
		for _, bid := range orphanModelBlocks {
			delete(s.dirtyUsed, bid)
		}
		if staleBaseStat != "" {
			delete(s.cacheStats, staleBaseStat)
		}
		s.mu.Unlock()
	}
	if deleted > 0 {
		s.dbWrites.Add(1)
	}
	return deleted, false, nil
}
