package store

// HourlyStatRow represents one aggregated (hour, client, route, model) row persisted in translation_stats_hourly.
type HourlyStatRow struct {
	HourUnix      int64
	ClientKey     string
	ClientType    string
	ClientID      string
	RouteID       string
	Model         string
	SuccessCount  int64
	FailureCount  int64
	RequestCount  int64
	CacheHits     int64
	TermKept      int64
	TermMissed    int64
	VerbatimCount int64
	FallbackCount int64
	Chars         int64
	HistJSON      string
	ErrorsJSON    string
}

// LoadHourlyStats loads persisted hourly statistics with hour_unix >= sinceHourUnix.
func (s *Store) LoadHourlyStats(sinceHourUnix int64) ([]HourlyStatRow, error) {
	rows, err := s.readDB.Query(
		`SELECT hour_unix, client_key, client_type, client_id, route_id, model,
		        success_count, failure_count, request_count, cache_hits, term_kept, term_missed, verbatim_count, fallback_count, chars,
		        hist_json, errors_json
		 FROM translation_stats_hourly
		 WHERE hour_unix >= ?
		 ORDER BY hour_unix ASC`,
		sinceHourUnix,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []HourlyStatRow
	for rows.Next() {
		var r HourlyStatRow
		if err := rows.Scan(
			&r.HourUnix, &r.ClientKey, &r.ClientType, &r.ClientID, &r.RouteID, &r.Model,
			&r.SuccessCount, &r.FailureCount, &r.RequestCount, &r.CacheHits, &r.TermKept, &r.TermMissed, &r.VerbatimCount, &r.FallbackCount, &r.Chars,
			&r.HistJSON, &r.ErrorsJSON,
		); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// SaveHourlyStats atomically replaces rows for dirtyHours and prunes rows older than cutoffHourUnix.
// When dirtyHours is empty it performs no SQLite writes.
func (s *Store) SaveHourlyStats(dirtyHours []int64, rows []HourlyStatRow, cutoffHourUnix int64) error {
	if len(dirtyHours) == 0 {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM translation_stats_hourly WHERE hour_unix < ?`, cutoffHourUnix); err != nil {
		_ = tx.Rollback()
		return err
	}
	delStmt, err := tx.Prepare(`DELETE FROM translation_stats_hourly WHERE hour_unix = ?`)
	if err != nil {
		_ = tx.Rollback()
		return err
	}
	defer delStmt.Close()
	for _, h := range dirtyHours {
		if _, err := delStmt.Exec(h); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	if len(rows) > 0 {
		insStmt, err := tx.Prepare(
			`INSERT INTO translation_stats_hourly (
				hour_unix, client_key, client_type, client_id, route_id, model,
				success_count, failure_count, request_count, cache_hits, term_kept, term_missed, verbatim_count, fallback_count, chars,
				hist_json, errors_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		if err != nil {
			_ = tx.Rollback()
			return err
		}
		defer insStmt.Close()
		for _, r := range rows {
			if _, err := insStmt.Exec(
				r.HourUnix, r.ClientKey, r.ClientType, r.ClientID, r.RouteID, r.Model,
				r.SuccessCount, r.FailureCount, r.RequestCount, r.CacheHits, r.TermKept, r.TermMissed, r.VerbatimCount, r.FallbackCount, r.Chars,
				r.HistJSON, r.ErrorsJSON,
			); err != nil {
				_ = tx.Rollback()
				return err
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.dbWrites.Add(1)
	return nil
}
