package store

import (
	"errors"
	"math"
	"sort"
	"strings"
	"time"
)

type hotCacheEntry struct {
	value   string
	blockID string
}

type scopeCounter struct {
	hits   int64
	misses int64
}

type CacheScopeStat struct {
	Scope   string `json:"scope"`
	Entries int64  `json:"entries"`
	Bytes   int64  `json:"bytes"`
	Hits    int64  `json:"hits"`
	Misses  int64  `json:"misses"`
}

type CacheStats struct {
	BudgetBytes int64            `json:"budget_bytes"`
	UsedBytes   int64            `json:"used_bytes"`
	Scopes      []CacheScopeStat `json:"scopes"`
	Since       time.Time        `json:"since"`
}

type LegacyScopeMapping struct {
	OldScope string
	NewScope string
}

type ClearCacheOpts struct {
	Scope   string
	RouteID string
	Model   string
	All     bool
}

// ParseScopeRouteAndModel extracts route_id and model from a cache scope string.
func ParseScopeRouteAndModel(scope string) (routeID, model string) {
	if strings.HasPrefix(scope, "local:") {
		rest := strings.TrimPrefix(scope, "local:")
		if idx := strings.LastIndex(rest, ":"); idx > 0 {
			rest = rest[:idx]
		}
		return "local", rest
	}
	if strings.HasPrefix(scope, "cloud:") {
		rest := strings.TrimPrefix(scope, "cloud:")
		// Legacy formats: cloud:chat:<host>:<model>:<policy>, cloud:deepl:<host>:deepl
		if strings.HasPrefix(rest, "chat:") || strings.HasPrefix(rest, "deepl:") {
			return "", rest
		}
		first := strings.IndexByte(rest, ':')
		if first <= 0 {
			return rest, ""
		}
		routeID = rest[:first]
		after := rest[first+1:]
		if after == "deepl" {
			return routeID, "deepl"
		}
		if last := strings.LastIndexByte(after, ':'); last > 0 {
			return routeID, after[:last]
		}
		return routeID, after
	}
	return "", ""
}

func (s *Store) recordBlockHit(blockID string) {
	if blockID == "" {
		return
	}
	s.mu.Lock()
	s.useSeq++
	if s.dirtyUsed == nil {
		s.dirtyUsed = make(map[string]int64)
	}
	s.dirtyUsed[blockID] = s.useSeq
	s.mu.Unlock()
}

const maxCacheStatsScopes = 256

func (s *Store) recordScopeStat(scope string, hit bool) {
	if scope == "" {
		return
	}
	s.mu.Lock()
	if s.cacheStats == nil {
		s.cacheStats = make(map[string]*scopeCounter)
	}
	c := s.cacheStats[scope]
	if c == nil {
		if len(s.cacheStats) >= maxCacheStatsScopes {
			var evictKey string
			var minTotal int64 = math.MaxInt64
			for k, existing := range s.cacheStats {
				tot := existing.hits + existing.misses
				if tot < minTotal {
					minTotal = tot
					evictKey = k
				}
			}
			if evictKey != "" {
				delete(s.cacheStats, evictKey)
			}
		}
		c = &scopeCounter{}
		s.cacheStats[scope] = c
	}
	if hit {
		c.hits++
	} else {
		c.misses++
	}
	s.mu.Unlock()
}

func (s *Store) WriteCount() int64 {
	return s.dbWrites.Load()
}

func (s *Store) HotMaxBytes() int64 {
	return s.hot.maxBytes
}

func (s *Store) DecodedMaxBytes() int64 {
	return s.decoded.maxBytes
}

func (s *Store) CacheStats() (CacheStats, error) {
	s.mu.Lock()
	budget := s.budgetBytes
	since := s.statsSince
	statsCopy := make(map[string]scopeCounter, len(s.cacheStats))
	for sc, c := range s.cacheStats {
		statsCopy[sc] = *c
	}
	s.mu.Unlock()

	var usedBytes int64
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(bytes), 0) FROM model_blocks`).Scan(&usedBytes)

	byScope := make(map[string]*CacheScopeStat)
	rows, err := s.db.Query(`
		SELECT mc.scope, COUNT(*), COALESCE(SUM(mb.bytes * 1.0 / bc.cnt), 0)
		FROM model_cache mc
		JOIN model_blocks mb ON mb.block_id = mc.block_id
		JOIN (SELECT block_id, COUNT(*) AS cnt FROM model_cache GROUP BY block_id) bc ON bc.block_id = mc.block_id
		GROUP BY mc.scope
		ORDER BY mc.scope ASC`)
	if err != nil {
		return CacheStats{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var sc string
		var entries int64
		var b float64
		if err := rows.Scan(&sc, &entries, &b); err == nil {
			byScope[sc] = &CacheScopeStat{
				Scope:   sc,
				Entries: entries,
				Bytes:   int64(math.Round(b)),
			}
		}
	}
	_ = rows.Close()

	for sc, c := range statsCopy {
		if st := byScope[sc]; st != nil {
			st.Hits = c.hits
			st.Misses = c.misses
		}
	}

	scopes := make([]CacheScopeStat, 0, len(byScope))
	for _, st := range byScope {
		if st.Entries > 0 {
			scopes = append(scopes, *st)
		}
	}
	sort.Slice(scopes, func(i, j int) bool { return scopes[i].Scope < scopes[j].Scope })

	return CacheStats{
		BudgetBytes: budget,
		UsedBytes:   usedBytes,
		Scopes:      scopes,
		Since:       since,
	}, nil
}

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

func (s *Store) ClearCache(opts ClearCacheOpts) (int64, bool, error) {
	s.flushMu.Lock()
	defer s.flushMu.Unlock()

	setCount := 0
	if opts.All {
		setCount++
	}
	if strings.TrimSpace(opts.Scope) != "" {
		setCount++
	}
	if strings.TrimSpace(opts.RouteID) != "" {
		setCount++
	}
	if strings.TrimSpace(opts.Model) != "" {
		setCount++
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
		if opts.Scope != "" {
			return sc == strings.TrimSpace(opts.Scope)
		}
		if opts.RouteID != "" {
			rid := strings.TrimSpace(opts.RouteID)
			if rid == "local" {
				return strings.HasPrefix(sc, "local:")
			}
			return strings.HasPrefix(sc, "cloud:"+rid+":")
		}
		if opts.Model != "" {
			_, m := ParseScopeRouteAndModel(sc)
			return m == strings.TrimSpace(opts.Model)
		}
		return false
	}

	// Collect matching scopes from DB.
	rows, err := s.db.Query(`SELECT DISTINCT scope FROM model_cache`)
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
					delete(s.pendingNorm, it.normCompound)
				}
			}
			if it.tplCompound != "" {
				if pt, ok := s.pendingTpl[it.tplCompound]; ok && pt.ownerCompound == k {
					delete(s.pendingTpl, it.tplCompound)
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
	s.hot.Clear()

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
		bRows, bErr := tx.Query(`SELECT DISTINCT block_id FROM model_cache WHERE scope = ?`, sc)
		if bErr == nil {
			for bRows.Next() {
				var bid string
				if bRows.Scan(&bid) == nil && bid != "" {
					affectedBlocks[bid] = true
				}
			}
			_ = bRows.Close()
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

	var orphanModelBlocks []string
	for bid := range affectedBlocks {
		var cnt int
		_ = tx.QueryRow(`SELECT COUNT(*) FROM model_cache WHERE block_id = ?`, bid).Scan(&cnt)
		if cnt == 0 {
			if _, err := tx.Exec(`DELETE FROM model_blocks WHERE block_id = ?`, bid); err != nil {
				_ = tx.Rollback()
				return 0, false, err
			}
			orphanModelBlocks = append(orphanModelBlocks, bid)
			deleteUnreferencedBlockTx(tx, s.decoded, bid)
		}
	}

	if err := tx.Commit(); err != nil {
		return 0, false, err
	}
	if len(orphanModelBlocks) > 0 {
		s.mu.Lock()
		for _, bid := range orphanModelBlocks {
			delete(s.dirtyUsed, bid)
		}
		s.mu.Unlock()
	}
	if deleted > 0 {
		s.dbWrites.Add(1)
	}
	return deleted, false, nil
}
