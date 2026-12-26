package auth

import (
	"sort"
	"strconv"
	"strings"
	"time"
)

// Revoke transitions an active grant to revoked. Ended grants are returned unchanged without invoking OnEnd.
func (s *Store) Revoke(id, reason string) (Grant, error) {
	s.mu.Lock()
	g, ok := s.byID[id]
	if !ok {
		s.mu.Unlock()
		return Grant{}, ErrNotFound
	}
	if g.Status != StatusActive {
		out := cloneGrant(g)
		s.mu.Unlock()
		return out, nil
	}

	now := s.now()
	if err := s.ensureDBLocked(); err != nil {
		s.mu.Unlock()
		return Grant{}, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		s.mu.Unlock()
		return Grant{}, err
	}
	if _, err := tx.Exec(
		`UPDATE client_grants SET status = ?, ended_at = ?, end_reason = ? WHERE id = ?`,
		StatusRevoked, now.UnixMilli(), reason, g.ID,
	); err != nil {
		_ = tx.Rollback()
		s.mu.Unlock()
		return Grant{}, err
	}
	if err := insertEventTx(tx, now, g.ID, EventRevoked, reason); err != nil {
		_ = tx.Rollback()
		s.mu.Unlock()
		return Grant{}, err
	}
	if err := tx.Commit(); err != nil {
		s.mu.Unlock()
		return Grant{}, err
	}

	endedAt := now
	g.Status = StatusRevoked
	g.EndedAt = &endedAt
	g.EndReason = reason
	delete(s.activeByKey, clientKey{clientType: g.ClientType, clientID: strings.ToLower(g.ClientID)})
	delete(s.dirtyLastUsed, g.ID)
	delete(s.persistedLastUsed, g.ID)
	s.grantWrites.Add(1)
	out := cloneGrant(g)
	onEnd := s.onEnd
	s.mu.Unlock()

	if onEnd != nil {
		onEnd(out)
	}
	return out, nil
}

// RevokeWhere revokes all active grants matching match in a single transaction.
func (s *Store) RevokeWhere(match func(Grant) bool, reason string) ([]Grant, error) {
	if match == nil {
		return nil, nil
	}
	s.mu.Lock()
	var targets []*Grant
	for _, g := range s.activeByKey {
		if match(cloneGrant(g)) {
			targets = append(targets, g)
		}
	}
	if len(targets) == 0 {
		s.mu.Unlock()
		return nil, nil
	}
	sort.Slice(targets, func(i, j int) bool { return targets[i].ID < targets[j].ID })

	now := s.now()
	if err := s.ensureDBLocked(); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		s.mu.Unlock()
		return nil, err
	}
	for _, g := range targets {
		if _, err := tx.Exec(
			`UPDATE client_grants SET status = ?, ended_at = ?, end_reason = ? WHERE id = ?`,
			StatusRevoked, now.UnixMilli(), reason, g.ID,
		); err != nil {
			_ = tx.Rollback()
			s.mu.Unlock()
			return nil, err
		}
		if _, err := tx.Exec(
			`INSERT INTO client_grant_events(at, grant_id, kind, detail) VALUES (?, ?, ?, ?)`,
			now.UnixMilli(), g.ID, EventRevoked, reason,
		); err != nil {
			_ = tx.Rollback()
			s.mu.Unlock()
			return nil, err
		}
	}
	if err := trimEventsTx(tx); err != nil {
		_ = tx.Rollback()
		s.mu.Unlock()
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		s.mu.Unlock()
		return nil, err
	}

	revoked := make([]Grant, 0, len(targets))
	for _, g := range targets {
		endedAt := now
		g.Status = StatusRevoked
		g.EndedAt = &endedAt
		g.EndReason = reason
		delete(s.activeByKey, clientKey{clientType: g.ClientType, clientID: strings.ToLower(g.ClientID)})
		delete(s.dirtyLastUsed, g.ID)
		delete(s.persistedLastUsed, g.ID)
		revoked = append(revoked, cloneGrant(g))
	}
	s.grantWrites.Add(int64(len(targets)))
	onEnd := s.onEnd
	s.mu.Unlock()

	if onEnd != nil {
		for _, g := range revoked {
			onEnd(g)
		}
	}
	return revoked, nil
}

// LogEvent appends an audit event and trims client_grant_events to MaxEvents in a single transaction.
func (s *Store) LogEvent(grantID, kind, detail string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now()
	if err := s.ensureDBLocked(); err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	if err := insertEventTx(tx, now, grantID, kind, detail); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

// Events returns recent audit events ordered newest-first.
// limit <= 0 defaults to 100; limit > MaxEvents is capped at MaxEvents (500).
func (s *Store) Events(limit int) []Event {
	if limit <= 0 {
		limit = 100
	} else if limit > MaxEvents {
		limit = MaxEvents
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil
	}

	rows, err := s.db.Query(
		`SELECT at, grant_id, kind, detail FROM client_grant_events ORDER BY id DESC LIMIT ?`,
		limit,
	)
	if err != nil {
		return nil
	}
	defer func() { _ = rows.Close() }()

	var out []Event
	for rows.Next() {
		var atMs int64
		var ev Event
		if err := rows.Scan(&atMs, &ev.GrantID, &ev.Kind, &ev.Detail); err != nil {
			break
		}
		ev.At = time.UnixMilli(atMs).UTC()
		out = append(out, ev)
	}
	return out
}

// IdleDays returns the global default idle expiration days (default 90).
func (s *Store) IdleDays() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.idleDays
}

// SetIdleDays updates the global idle policy (30|90|180|0) and applies it to all active grants in one transaction.
func (s *Store) SetIdleDays(days int) error {
	policy, err := PolicyForDays(days)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	if err := s.ensureDBLocked(); err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(
		`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		metaKeyIdleDays, strconv.Itoa(days),
	); err != nil {
		_ = tx.Rollback()
		return err
	}
	res, err := tx.Exec(`UPDATE client_grants SET expires_policy = ? WHERE status = ?`, policy, StatusActive)
	if err != nil {
		_ = tx.Rollback()
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if n, rErr := res.RowsAffected(); rErr == nil && n > 0 {
		s.grantWrites.Add(n)
	}
	s.idleDays = days
	for _, g := range s.activeByKey {
		g.ExpiresPolicy = policy
	}
	return nil
}

// Prune removes ended grants older than now - EndedRetention and trims events to MaxEvents.
// It performs zero writes when nothing qualifies for deletion.
func (s *Store) Prune() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return 0, nil
	}

	cutoff := s.now().Add(-EndedRetention).UnixMilli()
	var expiredCount int
	if err := s.db.QueryRow(
		`SELECT COUNT(1) FROM client_grants WHERE status != ? AND ended_at IS NOT NULL AND ended_at < ?`,
		StatusActive, cutoff,
	).Scan(&expiredCount); err != nil {
		return 0, err
	}
	var eventCount int
	if err := s.db.QueryRow(`SELECT COUNT(1) FROM client_grant_events`).Scan(&eventCount); err != nil {
		return 0, err
	}
	if expiredCount == 0 && eventCount <= MaxEvents {
		return 0, nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	var deleted int64
	if expiredCount > 0 {
		res, err := tx.Exec(
			`DELETE FROM client_grants WHERE status != ? AND ended_at IS NOT NULL AND ended_at < ?`,
			StatusActive, cutoff,
		)
		if err != nil {
			_ = tx.Rollback()
			return 0, err
		}
		deleted, _ = res.RowsAffected()
	}
	if eventCount > MaxEvents {
		if _, err := tx.Exec(
			`DELETE FROM client_grant_events WHERE id NOT IN (
				SELECT id FROM client_grant_events ORDER BY id DESC LIMIT ?
			)`,
			MaxEvents,
		); err != nil {
			_ = tx.Rollback()
			return 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	if deleted > 0 {
		s.grantWrites.Add(deleted)
		cutoffTime := time.UnixMilli(cutoff).UTC()
		for id, g := range s.byID {
			if g.Status != StatusActive && g.EndedAt != nil && g.EndedAt.Before(cutoffTime) {
				delete(s.byID, id)
				delete(s.byHash, g.TokenHash)
				delete(s.dirtyLastUsed, id)
				delete(s.persistedLastUsed, id)
			}
		}
	}
	return int(deleted), nil
}

// ImportLegacy imports legacy plaintext grants once in a single transaction.
// Empty tokens and already-existing token hashes are skipped (idempotent, zero-write on repeat).
// When multiple entries share (client_type, lower(client_id)), only the one with the latest CreatedAt is imported.
func (s *Store) ImportLegacy(grants []LegacyGrant) (int, error) {
	if len(grants) == 0 {
		return 0, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now()
	type candidate struct {
		lg        LegacyGrant
		clientID  string
		tokenHash string
		createdAt time.Time
	}

	latestByKey := make(map[clientKey]candidate, len(grants))
	for _, lg := range grants {
		if lg.Token == "" {
			continue
		}
		createdAt := lg.CreatedAt
		if createdAt.IsZero() {
			createdAt = now
		} else {
			createdAt = createdAt.UTC().Truncate(time.Millisecond)
		}
		c := candidate{
			lg:        lg,
			clientID:  strings.ToLower(lg.ClientID),
			tokenHash: HashToken(lg.Token),
			createdAt: createdAt,
		}
		key := clientKey{clientType: lg.ClientType, clientID: c.clientID}
		if prev, exists := latestByKey[key]; !exists || c.createdAt.After(prev.createdAt) {
			latestByKey[key] = c
		}
	}

	toImport := make([]candidate, 0, len(latestByKey))
	for key, c := range latestByKey {
		if _, exists := s.byHash[c.tokenHash]; exists {
			continue
		}
		if _, active := s.activeByKey[key]; active {
			continue
		}
		toImport = append(toImport, c)
	}
	if len(toImport) == 0 {
		return 0, nil
	}
	sort.Slice(toImport, func(i, j int) bool {
		if !toImport[i].createdAt.Equal(toImport[j].createdAt) {
			return toImport[i].createdAt.Before(toImport[j].createdAt)
		}
		return toImport[i].lg.ID < toImport[j].lg.ID
	})

	policy, err := PolicyForDays(s.idleDays)
	if err != nil {
		policy = policyIdle90d
	}

	newGrants := make([]*Grant, 0, len(toImport))
	for _, c := range toImport {
		id := c.lg.ID
		if id == "" {
			id, err = newGrantID(s.random)
			if err != nil {
				return 0, err
			}
		}
		migratedAt := now
		newGrants = append(newGrants, &Grant{
			ID:                id,
			ClientType:        c.lg.ClientType,
			ClientID:          c.clientID,
			Label:             c.lg.Label,
			ClientVersion:     c.lg.Version,
			TokenHash:         c.tokenHash,
			TokenHint:         TokenHint(c.lg.Token),
			Scopes:            ScopesFor(c.lg.ClientType),
			FirstAuthorizedAt: c.createdAt,
			ExpiresPolicy:     policy,
			Status:            StatusActive,
			Migrated:          true,
			MigratedAt:        &migratedAt,
		})
	}

	if err := s.ensureDBLocked(); err != nil {
		return 0, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	for _, g := range newGrants {
		if err := insertGrantTx(tx, g); err != nil {
			_ = tx.Rollback()
			return 0, err
		}
		if _, err := tx.Exec(
			`INSERT INTO client_grant_events(at, grant_id, kind, detail) VALUES (?, ?, ?, ?)`,
			now.UnixMilli(), g.ID, EventAuthorized, "migrated",
		); err != nil {
			_ = tx.Rollback()
			return 0, err
		}
	}
	if err := trimEventsTx(tx); err != nil {
		_ = tx.Rollback()
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}

	for _, g := range newGrants {
		s.byID[g.ID] = g
		s.byHash[g.TokenHash] = g
		s.activeByKey[clientKey{clientType: g.ClientType, clientID: g.ClientID}] = g
	}
	s.grantWrites.Add(int64(len(newGrants)))
	return len(newGrants), nil
}
