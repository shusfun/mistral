package store

func (s *Store) Status() StoreStatus {
	var revisions, packs, packEntries, localEntries, cloudEntries int
	var modelCacheBytes, totalBlockBytes int64
	_ = s.db.QueryRow(`SELECT COUNT(DISTINCT k) FROM revisions`).Scan(&revisions)
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM packs WHERE active > 0 OR staging IS NOT NULL`).Scan(&packs)
	_ = s.db.QueryRow(`
		SELECT COALESCE(SUM(sn.entries), 0)
		FROM packs p
		JOIN snapshots sn ON sn.pack = p.id AND sn.version = p.active
		WHERE p.active > 0`).Scan(&packEntries)
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM model_cache WHERE channel = 'local'`).Scan(&localEntries)
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM model_cache WHERE channel = 'cloud'`).Scan(&cloudEntries)
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(bytes), 0) FROM model_blocks`).Scan(&modelCacheBytes)
	_ = s.db.QueryRow(`SELECT COALESCE(SUM(LENGTH(data)), 0) FROM blocks`).Scan(&totalBlockBytes)

	packList, _ := s.ListPacks()
	usageView, _ := s.UsageSummary()

	s.mu.Lock()
	pendingCount := len(s.pending)
	pendingBytes := s.pendingBytes
	droppedPending := s.droppedPending
	budget := s.budgetBytes
	writeErr := s.writeError
	lookups := s.lookups
	hits := s.hits
	s.mu.Unlock()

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
