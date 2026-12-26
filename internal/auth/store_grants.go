package auth

import (
	"crypto/subtle"
	"sort"
	"strings"
)

// Authenticate validates token using the in-memory hash index and constant-time hash comparison.
// Authenticate 校验 token；accept（可选）在过期判定之后、刷新 last_used 之前执行，
// 返回错误则整次鉴权失败且不续期（被拒的请求不得让授权保持活跃）。
func (s *Store) Authenticate(token, exe string, accept ...func(Grant) error) (Grant, error) {
	if token == "" {
		return Grant{}, ErrInvalidToken
	}
	hash := HashToken(token)

	s.mu.Lock()
	g, ok := s.byHash[hash]
	if !ok {
		s.mu.Unlock()
		return Grant{}, ErrInvalidToken
	}
	if subtle.ConstantTimeCompare([]byte(g.TokenHash), []byte(hash)) != 1 {
		s.mu.Unlock()
		return Grant{}, ErrInvalidToken
	}
	switch g.Status {
	case StatusRevoked, StatusReplaced:
		s.mu.Unlock()
		return Grant{}, ErrTokenRevoked
	case StatusExpired:
		s.mu.Unlock()
		return Grant{}, ErrTokenExpired
	}

	now := s.now()
	if exp := ExpiresAt(*g); exp != nil && !exp.After(now) {
		tx, err := s.db.Begin()
		if err != nil {
			s.mu.Unlock()
			return Grant{}, err
		}
		if _, err := tx.Exec(
			`UPDATE client_grants SET status = ?, ended_at = ?, end_reason = ? WHERE id = ?`,
			StatusExpired, now.UnixMilli(), EndIdle, g.ID,
		); err != nil {
			_ = tx.Rollback()
			s.mu.Unlock()
			return Grant{}, err
		}
		if err := insertEventTx(tx, now, g.ID, EventExpired, EndIdle); err != nil {
			_ = tx.Rollback()
			s.mu.Unlock()
			return Grant{}, err
		}
		if err := tx.Commit(); err != nil {
			s.mu.Unlock()
			return Grant{}, err
		}
		s.grantWrites.Add(1)
		endedAt := now
		g.Status = StatusExpired
		g.EndedAt = &endedAt
		g.EndReason = EndIdle
		delete(s.activeByKey, clientKey{clientType: g.ClientType, clientID: strings.ToLower(g.ClientID)})
		delete(s.dirtyLastUsed, g.ID)
		endedClone := cloneGrant(g)
		onEnd := s.onEnd
		s.mu.Unlock()
		if onEnd != nil {
			onEnd(endedClone)
		}
		return Grant{}, ErrTokenExpired
	}

	for _, fn := range accept {
		if fn == nil {
			continue
		}
		if err := fn(cloneGrant(g)); err != nil {
			s.mu.Unlock()
			return Grant{}, err
		}
	}

	nextExe := g.LastUsedExe
	if exe != "" {
		nextExe = exe
	}
	lastPersisted, hasPersisted := s.persistedLastUsed[g.ID]
	shouldPersist := !hasPersisted || now.Sub(lastPersisted) >= LastUsedPersistInterval

	if shouldPersist {
		if _, err := s.db.Exec(
			`UPDATE client_grants SET last_used_at = ?, last_used_exe = ? WHERE id = ?`,
			now.UnixMilli(), nextExe, g.ID,
		); err != nil {
			s.mu.Unlock()
			return Grant{}, err
		}
		s.grantWrites.Add(1)
		s.persistedLastUsed[g.ID] = now
		delete(s.dirtyLastUsed, g.ID)
	} else {
		s.dirtyLastUsed[g.ID] = dirtyUsage{at: now, exe: nextExe}
	}

	usedAt := now
	g.LastUsedAt = &usedAt
	g.LastUsedExe = nextExe
	out := cloneGrant(g)
	s.mu.Unlock()
	return out, nil
}

// Issue creates a new grant, atomically replacing any existing active grant for the same (client_type, lower(client_id)).
func (s *Store) Issue(req IssueRequest) (string, Grant, error) {
	token, err := NewToken(s.random)
	if err != nil {
		return "", Grant{}, err
	}
	newID, err := newGrantID(s.random)
	if err != nil {
		return "", Grant{}, err
	}
	clientID := strings.ToLower(req.ClientID)
	hash := HashToken(token)
	hint := TokenHint(token)

	s.mu.Lock()
	now := s.now()
	key := clientKey{clientType: req.ClientType, clientID: clientID}
	old := s.activeByKey[key]

	policy, err := PolicyForDays(s.idleDays)
	if err != nil {
		policy = policyIdle90d
	}

	ng := &Grant{
		ID:                  newID,
		ClientType:          req.ClientType,
		ClientID:            clientID,
		Label:               req.Label,
		ClientVersion:       req.ClientVersion,
		TokenHash:           hash,
		TokenHint:           hint,
		Scopes:              ScopesFor(req.ClientType),
		ApprovedExe:         req.ApprovedExe,
		ApprovedSigner:      req.ApprovedSigner,
		ApprovedSignerValid: cloneBoolPtr(req.ApprovedSignerValid),
		ApprovedParent:      req.ApprovedParent,
		FirstAuthorizedAt:   now,
		ExpiresPolicy:       policy,
		Status:              StatusActive,
	}
	eventKind := EventAuthorized
	if old != nil {
		reauthAt := now
		ng.FirstAuthorizedAt = old.FirstAuthorizedAt
		ng.DisplayName = old.DisplayName
		ng.ExpiresPolicy = old.ExpiresPolicy
		ng.ReauthorizeCount = old.ReauthorizeCount + 1
		ng.LastReauthorizedAt = &reauthAt
		eventKind = EventReauthorized
	}

	if err := s.ensureDBLocked(); err != nil {
		s.mu.Unlock()
		return "", Grant{}, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		s.mu.Unlock()
		return "", Grant{}, err
	}
	if old != nil {
		if _, err := tx.Exec(
			`UPDATE client_grants SET status = ?, ended_at = ?, end_reason = ? WHERE id = ?`,
			StatusReplaced, now.UnixMilli(), EndReplaced, old.ID,
		); err != nil {
			_ = tx.Rollback()
			s.mu.Unlock()
			return "", Grant{}, err
		}
		if err := insertEventTx(tx, now, old.ID, EventReplaced, newID); err != nil {
			_ = tx.Rollback()
			s.mu.Unlock()
			return "", Grant{}, err
		}
	}
	if err := insertGrantTx(tx, ng); err != nil {
		_ = tx.Rollback()
		s.mu.Unlock()
		return "", Grant{}, err
	}
	if err := insertEventTx(tx, now, ng.ID, eventKind, ""); err != nil {
		_ = tx.Rollback()
		s.mu.Unlock()
		return "", Grant{}, err
	}
	if err := tx.Commit(); err != nil {
		s.mu.Unlock()
		return "", Grant{}, err
	}

	var replacedClone Grant
	hasReplaced := false
	if old != nil {
		endedAt := now
		old.Status = StatusReplaced
		old.EndedAt = &endedAt
		old.EndReason = EndReplaced
		delete(s.dirtyLastUsed, old.ID)
		delete(s.persistedLastUsed, old.ID)
		replacedClone = cloneGrant(old)
		hasReplaced = true
		s.grantWrites.Add(1)
	}
	s.grantWrites.Add(1)
	s.byID[ng.ID] = ng
	s.byHash[ng.TokenHash] = ng
	s.activeByKey[key] = ng
	out := cloneGrant(ng)
	onEnd := s.onEnd
	s.mu.Unlock()

	if hasReplaced && onEnd != nil {
		onEnd(replacedClone)
	}
	return token, out, nil
}

// ActiveFor returns the active grant for (clientType, lower(clientID)).
func (s *Store) ActiveFor(clientType, clientID string) (Grant, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	g, ok := s.activeByKey[clientKey{clientType: clientType, clientID: strings.ToLower(clientID)}]
	if !ok {
		return Grant{}, false
	}
	return cloneGrant(g), true
}

// Get returns the grant with the given ID.
func (s *Store) Get(id string) (Grant, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	g, ok := s.byID[id]
	if !ok {
		return Grant{}, false
	}
	return cloneGrant(g), true
}

// List returns grants matching filter ("active"|"ended"|"all") ordered by FirstAuthorizedAt descending.
func (s *Store) List(filter string) []Grant {
	s.mu.Lock()
	out := make([]Grant, 0, len(s.byID))
	for _, g := range s.byID {
		switch filter {
		case "active":
			if g.Status != StatusActive {
				continue
			}
		case "ended":
			if g.Status == StatusActive {
				continue
			}
		case "all", "":
		default:
			continue
		}
		out = append(out, cloneGrant(g))
	}
	s.mu.Unlock()

	sort.Slice(out, func(i, j int) bool {
		if !out[i].FirstAuthorizedAt.Equal(out[j].FirstAuthorizedAt) {
			return out[i].FirstAuthorizedAt.After(out[j].FirstAuthorizedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// Update modifies displayName and/or expiresPolicy for an existing grant.
func (s *Store) Update(id string, displayName *string, expiresPolicy *string) (Grant, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	g, ok := s.byID[id]
	if !ok {
		return Grant{}, ErrNotFound
	}
	nextDisplay := g.DisplayName
	if displayName != nil {
		nextDisplay = *displayName
	}
	nextPolicy := g.ExpiresPolicy
	if expiresPolicy != nil {
		if _, _, err := parsePolicyDays(*expiresPolicy); err != nil {
			return Grant{}, ErrInvalidPolicy
		}
		nextPolicy = *expiresPolicy
	}
	if nextDisplay == g.DisplayName && nextPolicy == g.ExpiresPolicy {
		return cloneGrant(g), nil
	}
	if err := s.ensureDBLocked(); err != nil {
		return Grant{}, err
	}
	if _, err := s.db.Exec(
		`UPDATE client_grants SET display_name = ?, expires_policy = ? WHERE id = ?`,
		nextDisplay, nextPolicy, g.ID,
	); err != nil {
		return Grant{}, err
	}
	s.grantWrites.Add(1)
	g.DisplayName = nextDisplay
	g.ExpiresPolicy = nextPolicy
	return cloneGrant(g), nil
}
