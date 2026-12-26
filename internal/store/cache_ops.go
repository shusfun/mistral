package store

import (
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
	Scope         string     `json:"scope"`
	Entries       int64      `json:"entries"`
	Bytes         int64      `json:"bytes"`
	Hits          int64      `json:"hits"`
	Misses        int64      `json:"misses"`
	LastWrittenAt *time.Time `json:"last_written_at,omitempty"`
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

const glossaryScopeSuffixLen = 14 // "-g" + 12 lowercase hex chars

// extractGlossarySuffix returns the trailing "-g[0-9a-f]{12}" suffix of scope, or "".
func extractGlossarySuffix(scope string) string {
	if len(scope) < glossaryScopeSuffixLen {
		return ""
	}
	suf := scope[len(scope)-glossaryScopeSuffixLen:]
	if suf[0] != '-' || suf[1] != 'g' {
		return ""
	}
	for i := 2; i < glossaryScopeSuffixLen; i++ {
		c := suf[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return ""
		}
	}
	return suf
}

// BaseScopeWithoutGlossary strips a trailing "-g[0-9a-f]{12}" glossary digest suffix.
func BaseScopeWithoutGlossary(scope string) string {
	if extractGlossarySuffix(scope) != "" {
		return scope[:len(scope)-glossaryScopeSuffixLen]
	}
	return scope
}

func requiredGlossarySuffixes(itemScopes []string, cloudOnly bool) map[string]bool {
	var out map[string]bool
	for _, sc := range itemScopes {
		if cloudOnly && isLocalScope(sc) {
			continue
		}
		if suf := extractGlossarySuffix(sc); suf != "" {
			if out == nil {
				out = make(map[string]bool, 2)
			}
			out[suf] = true
		}
	}
	return out
}

func matchGlossaryFallbackScope(candScope string, required map[string]bool) bool {
	suf := extractGlossarySuffix(candScope)
	if len(required) == 0 {
		return suf == ""
	}
	return required[suf]
}

// glossarySuffixSQLClause returns an SQL predicate (starting with " AND ") and args
// so ORDER BY created_at DESC LIMIT 5 only considers scopes matching the required glossary suffix.
func glossarySuffixSQLClause(required map[string]bool) (string, []any) {
	if len(required) == 0 {
		return ` AND NOT (length(scope) >= 14 AND substr(scope, -14) GLOB '-g[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')`, nil
	}
	if len(required) == 1 {
		for suf := range required {
			return ` AND length(scope) >= 14 AND substr(scope, -14) = ?`, []any{suf}
		}
	}
	sufs := make([]string, 0, len(required))
	for suf := range required {
		sufs = append(sufs, suf)
	}
	sort.Strings(sufs)
	placeholders := make([]string, len(sufs))
	args := make([]any, len(sufs))
	for i, suf := range sufs {
		placeholders[i] = "?"
		args[i] = suf
	}
	return ` AND length(scope) >= 14 AND substr(scope, -14) IN (` + strings.Join(placeholders, ",") + `)`, args
}

// ParseScopeRouteAndModel extracts route_id and model from a cache scope string.
func ParseScopeRouteAndModel(scope string) (routeID, model string) {
	scope = BaseScopeWithoutGlossary(scope)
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
	scope = BaseScopeWithoutGlossary(strings.TrimSpace(scope))
	if scope == "" {
		return
	}
	s.mu.Lock()
	s.recordScopeStatLocked(scope, hit)
	s.mu.Unlock()
}

func (s *Store) recordScopeStatLocked(scope string, hit bool) {
	scope = BaseScopeWithoutGlossary(strings.TrimSpace(scope))
	if scope == "" {
		return
	}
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
	s.mu.RLock()
	budget := s.budgetBytes
	since := s.statsSince
	statsCopy := make(map[string]scopeCounter, len(s.cacheStats))
	for sc, c := range s.cacheStats {
		statsCopy[sc] = *c
	}
	s.mu.RUnlock()

	usedBytes := s.modelBytes.Load()

	byScope := make(map[string]*CacheScopeStat)
	rawBytesByBase := make(map[string]float64)
	lastWrittenByBase := make(map[string]int64)
	rows, err := s.readDB.Query(`
		SELECT mc.scope, COUNT(*), COALESCE(SUM(mb.bytes * 1.0 / bc.cnt), 0), COALESCE(MAX(mc.created_at), 0)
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
		var maxCreatedMs int64
		if err := rows.Scan(&sc, &entries, &b, &maxCreatedMs); err == nil {
			base := BaseScopeWithoutGlossary(sc)
			st := byScope[base]
			if st == nil {
				st = &CacheScopeStat{Scope: base}
				byScope[base] = st
			}
			st.Entries += entries
			rawBytesByBase[base] += b
			if maxCreatedMs > lastWrittenByBase[base] {
				lastWrittenByBase[base] = maxCreatedMs
			}
		}
	}
	_ = rows.Close()
	for base, b := range rawBytesByBase {
		if st := byScope[base]; st != nil {
			st.Bytes = int64(math.Round(b))
			if ms := lastWrittenByBase[base]; ms > 0 {
				t := time.UnixMilli(ms).UTC()
				st.LastWrittenAt = &t
			}
		}
	}

	for sc, c := range statsCopy {
		base := BaseScopeWithoutGlossary(sc)
		if st := byScope[base]; st != nil {
			st.Hits += c.hits
			st.Misses += c.misses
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
