package store

func (s *Store) setWriteError(code string) {
	s.mu.Lock()
	s.writeError = code
	s.mu.Unlock()
}

func (s *Store) Counters() (lookups, hits int64) {
	if s == nil {
		return 0, 0
	}
	s.mu.RLock()
	lookups = s.lookups
	hits = s.hits
	s.mu.RUnlock()
	return lookups, hits
}

func (s *Store) Status() StoreStatus {
	var revisions, packs, packEntries, localEntries, cloudEntries int
	var modelCacheBytes, totalBlockBytes int64
	_ = s.readDB.QueryRow(`SELECT COUNT(DISTINCT k) FROM revisions`).Scan(&revisions)
	_ = s.readDB.QueryRow(`SELECT COUNT(*) FROM packs WHERE active > 0 OR staging IS NOT NULL`).Scan(&packs)
	_ = s.readDB.QueryRow(`
		SELECT COALESCE(SUM(sn.entries), 0)
		FROM packs p
		JOIN snapshots sn ON sn.pack = p.id AND sn.version = p.active
		WHERE p.active > 0`).Scan(&packEntries)
	_ = s.readDB.QueryRow(`SELECT COUNT(*) FROM model_cache WHERE channel = 'local'`).Scan(&localEntries)
	_ = s.readDB.QueryRow(`SELECT COUNT(*) FROM model_cache WHERE channel = 'cloud'`).Scan(&cloudEntries)
	modelCacheBytes = s.modelBytes.Load()
	_ = s.readDB.QueryRow(`SELECT COALESCE(SUM(LENGTH(data)), 0) FROM blocks`).Scan(&totalBlockBytes)

	packList, _ := s.ListPacks()
	usageView, _ := s.UsageSummary()

	s.mu.RLock()
	pendingCount := len(s.pending)
	pendingBytes := s.pendingBytes
	droppedPending := s.droppedPending
	budget := s.budgetBytes
	writeErr := s.writeError
	lookups := s.lookups
	hits := s.hits
	s.mu.RUnlock()

	return StoreStatus{
		Revisions:         revisions,
		Packs:             packs,
		PackEntries:       packEntries,
		ModelEntries:      localEntries + cloudEntries,
		LocalCacheEntries: localEntries,
		CloudCacheEntries: cloudEntries,
		ModelCacheBytes:   modelCacheBytes,
		TotalBlockBytes:   totalBlockBytes,
		PendingEntries:    pendingCount,
		PendingBytes:      pendingBytes,
		DroppedPending:    droppedPending,
		BudgetBytes:       budget,
		WriteError:        writeErr,
		Lookups:           lookups,
		Hits:              hits,
		PackList:          packList,
		Usage:             usageView,
	}
}
