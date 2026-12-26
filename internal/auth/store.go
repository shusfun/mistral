package auth

import (
	"crypto/rand"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/shusfun/mistral/internal/safefs"
	_ "modernc.org/sqlite"
)

//go:embed migrations/*.sql
var migrationFS embed.FS

// Options configures a Store.
type Options struct {
	Now    func() time.Time
	Random io.Reader
	OnEnd  func(g Grant)
}

// Grant represents a client authorization record.
type Grant struct {
	ID                  string
	ClientType          string
	ClientID            string
	Label               string
	DisplayName         string
	ClientVersion       string
	TokenHash           string
	TokenHint           string
	Scopes              []string
	ApprovedExe         string
	ApprovedSigner      string
	ApprovedSignerValid *bool
	ApprovedParent      string
	FirstAuthorizedAt   time.Time
	LastReauthorizedAt  *time.Time
	ReauthorizeCount    int
	LastUsedAt          *time.Time
	LastUsedExe         string
	ExpiresPolicy       string
	Status              string
	EndedAt             *time.Time
	EndReason           string
	Migrated            bool
	MigratedAt          *time.Time
}

// IssueRequest carries metadata for issuing a new client grant.
type IssueRequest struct {
	ClientType          string
	ClientID            string
	Label               string
	ClientVersion       string
	ApprovedExe         string
	ApprovedSigner      string
	ApprovedSignerValid *bool
	ApprovedParent      string
}

// LegacyGrant represents an old grant imported from secrets.json.
type LegacyGrant struct {
	ID         string
	ClientType string
	ClientID   string
	Token      string
	Label      string
	Version    string
	CreatedAt  time.Time
}

// Event represents an audit record in client_grant_events.
type Event struct {
	At      time.Time
	GrantID string
	Kind    string
	Detail  string
}

type clientKey struct {
	clientType string
	clientID   string // always lowercased
}

type dirtyUsage struct {
	at  time.Time
	exe string
}

// Store persists hashed client grants in <dataDir>/auth.db with an in-memory index.
type Store struct {
	db     *sql.DB
	dbPath string
	nowFn  func() time.Time
	random io.Reader
	onEnd  func(g Grant)

	mu                sync.Mutex
	closed            bool
	byID              map[string]*Grant
	byHash            map[string]*Grant
	activeByKey       map[clientKey]*Grant
	persistedLastUsed map[string]time.Time
	dirtyLastUsed     map[string]dirtyUsage
	idleDays          int

	grantWrites atomic.Int64
}

// Open initializes a Store for <dataDir>/auth.db. If auth.db does not exist yet,
// Open leaves it uncreated (s.db == nil, zero disk writes) until the first write.
// When auth.db already exists, Open opens it, runs migrations, loads grants, and prunes once.
func Open(dataDir string, opts Options) (*Store, error) {
	absDir, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, err
	}
	if err := safefs.ValidatePath(absDir); err != nil {
		return nil, err
	}
	dbPath := filepath.Join(absDir, "auth.db")
	if err := safefs.ValidatePath(dbPath); err != nil {
		return nil, err
	}

	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	rnd := opts.Random
	if rnd == nil {
		rnd = rand.Reader
	}

	s := &Store{
		dbPath:            dbPath,
		nowFn:             nowFn,
		random:            rnd,
		onEnd:             opts.OnEnd,
		byID:              make(map[string]*Grant),
		byHash:            make(map[string]*Grant),
		activeByKey:       make(map[clientKey]*Grant),
		persistedLastUsed: make(map[string]time.Time),
		dirtyLastUsed:     make(map[string]dirtyUsage),
		idleDays:          defaultIdleDays,
	}

	if _, statErr := os.Stat(dbPath); statErr != nil {
		if os.IsNotExist(statErr) {
			return s, nil
		}
		return nil, statErr
	}
	if err := s.ensureDBLocked(); err != nil {
		return nil, err
	}
	if err := s.loadAll(); err != nil {
		_ = s.db.Close()
		s.db = nil
		return nil, err
	}
	if _, err := s.Prune(); err != nil {
		_ = s.db.Close()
		s.db = nil
		return nil, err
	}
	return s, nil
}

// ensureDBLocked lazily creates the data directory (restricted to current user),
// opens auth.db in WAL mode, and runs migrations. Callers must hold s.mu (or own s in Open).
func (s *Store) ensureDBLocked() error {
	if s.closed {
		return sql.ErrConnDone
	}
	if s.db != nil {
		return nil
	}
	absDir := filepath.Dir(s.dbPath)
	dirExisted := true
	if _, statErr := os.Stat(absDir); os.IsNotExist(statErr) {
		dirExisted = false
	}
	if err := os.MkdirAll(absDir, 0700); err != nil {
		return err
	}
	if !dirExisted {
		if err := restrictDirToCurrentUser(absDir); err != nil {
			return err
		}
	}
	dsn := s.dbPath + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	s.db = db
	applied, err := s.runMigrations()
	if err != nil {
		_ = db.Close()
		s.db = nil
		return err
	}
	if applied {
		// Flush initial schema pages into auth.db so a subsequent idle Open+Close performs zero writes.
		_, _ = db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	}
	for _, p := range []string{s.dbPath, s.dbPath + "-wal", s.dbPath + "-shm"} {
		if err := restrictFileToCurrentUser(p); err != nil {
			_ = db.Close()
			s.db = nil
			return err
		}
	}
	return nil
}

// Close flushes any dirty in-memory last_used values (zero-write if clean) and closes auth.db.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	if s.db == nil {
		return nil
	}

	var flushErr error
	if len(s.dirtyLastUsed) > 0 {
		tx, err := s.db.Begin()
		if err != nil {
			flushErr = err
		} else {
			for id, du := range s.dirtyLastUsed {
				if _, err := tx.Exec(
					`UPDATE client_grants SET last_used_at = ?, last_used_exe = ? WHERE id = ?`,
					du.at.UnixMilli(), du.exe, id,
				); err != nil {
					_ = tx.Rollback()
					flushErr = err
					break
				}
			}
			if flushErr == nil {
				if err := tx.Commit(); err != nil {
					flushErr = err
				} else {
					s.grantWrites.Add(int64(len(s.dirtyLastUsed)))
					for id, du := range s.dirtyLastUsed {
						s.persistedLastUsed[id] = du.at
					}
					clear(s.dirtyLastUsed)
				}
			}
		}
	}
	closeErr := s.db.Close()
	if flushErr != nil {
		return flushErr
	}
	return closeErr
}

func (s *Store) now() time.Time {
	return s.nowFn().UTC().Truncate(time.Millisecond)
}

func (s *Store) runMigrations() (bool, error) {
	var hasTable int
	err := s.db.QueryRow(
		`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`,
	).Scan(&hasTable)
	if errors.Is(err, sql.ErrNoRows) {
		if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
			version    INTEGER PRIMARY KEY,
			applied_at INTEGER NOT NULL
		)`); err != nil {
			return false, err
		}
	} else if err != nil {
		return false, err
	}

	entries, err := migrationFS.ReadDir("migrations")
	if err != nil {
		return false, err
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)

	applied := false
	for _, name := range names {
		var version int
		if _, err := fmt.Sscanf(name, "%04d_", &version); err != nil || version <= 0 {
			return applied, fmt.Errorf("invalid migration filename: %s", name)
		}
		var exists int
		err := s.db.QueryRow(`SELECT 1 FROM schema_migrations WHERE version = ?`, version).Scan(&exists)
		if err == nil {
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return applied, err
		}
		sqlBytes, err := migrationFS.ReadFile("migrations/" + name)
		if err != nil {
			return applied, err
		}
		tx, err := s.db.Begin()
		if err != nil {
			return applied, err
		}
		if _, err := tx.Exec(string(sqlBytes)); err != nil {
			_ = tx.Rollback()
			return applied, fmt.Errorf("migration %s failed: %w", name, err)
		}
		if _, err := tx.Exec(`INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)`, version, s.now().UnixMilli()); err != nil {
			_ = tx.Rollback()
			return applied, err
		}
		if err := tx.Commit(); err != nil {
			return applied, err
		}
		applied = true
	}
	return applied, nil
}

func (s *Store) loadAll() error {
	var rawIdle string
	err := s.db.QueryRow(`SELECT value FROM meta WHERE key = ?`, metaKeyIdleDays).Scan(&rawIdle)
	if err == nil {
		if days, pErr := strconv.Atoi(strings.TrimSpace(rawIdle)); pErr == nil {
			if _, vErr := PolicyForDays(days); vErr == nil {
				s.idleDays = days
			}
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	rows, err := s.db.Query(`SELECT
		id, client_type, client_id, label, display_name, client_version,
		token_hash, token_hint, scopes,
		approved_exe, approved_signer, approved_signer_valid, approved_parent,
		first_authorized_at, last_reauthorized_at, reauthorize_count,
		last_used_at, last_used_exe, expires_policy,
		status, ended_at, end_reason, migrated, migrated_at
	FROM client_grants`)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		g, err := scanGrant(rows)
		if err != nil {
			return err
		}
		s.byID[g.ID] = g
		s.byHash[g.TokenHash] = g
		if g.Status == StatusActive {
			s.activeByKey[clientKey{clientType: g.ClientType, clientID: strings.ToLower(g.ClientID)}] = g
		}
		if g.LastUsedAt != nil {
			s.persistedLastUsed[g.ID] = *g.LastUsedAt
		}
	}
	return rows.Err()
}

func scanGrant(rows *sql.Rows) (*Grant, error) {
	var g Grant
	var scopesStr string
	var signerValid sql.NullInt64
	var firstAuthMs int64
	var lastReauthMs sql.NullInt64
	var lastUsedMs sql.NullInt64
	var endedMs sql.NullInt64
	var migratedInt int
	var migratedMs sql.NullInt64

	if err := rows.Scan(
		&g.ID, &g.ClientType, &g.ClientID, &g.Label, &g.DisplayName, &g.ClientVersion,
		&g.TokenHash, &g.TokenHint, &scopesStr,
		&g.ApprovedExe, &g.ApprovedSigner, &signerValid, &g.ApprovedParent,
		&firstAuthMs, &lastReauthMs, &g.ReauthorizeCount,
		&lastUsedMs, &g.LastUsedExe, &g.ExpiresPolicy,
		&g.Status, &endedMs, &g.EndReason, &migratedInt, &migratedMs,
	); err != nil {
		return nil, err
	}
	if scopesStr != "" {
		g.Scopes = strings.Split(scopesStr, ",")
	}
	if signerValid.Valid {
		v := signerValid.Int64 != 0
		g.ApprovedSignerValid = &v
	}
	g.FirstAuthorizedAt = time.UnixMilli(firstAuthMs).UTC()
	if lastReauthMs.Valid {
		t := time.UnixMilli(lastReauthMs.Int64).UTC()
		g.LastReauthorizedAt = &t
	}
	if lastUsedMs.Valid {
		t := time.UnixMilli(lastUsedMs.Int64).UTC()
		g.LastUsedAt = &t
	}
	if endedMs.Valid {
		t := time.UnixMilli(endedMs.Int64).UTC()
		g.EndedAt = &t
	}
	g.Migrated = migratedInt != 0
	if migratedMs.Valid {
		t := time.UnixMilli(migratedMs.Int64).UTC()
		g.MigratedAt = &t
	}
	return &g, nil
}

func cloneTimePtr(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	c := *t
	return &c
}

func cloneBoolPtr(b *bool) *bool {
	if b == nil {
		return nil
	}
	c := *b
	return &c
}

func cloneGrant(g *Grant) Grant {
	if g == nil {
		return Grant{}
	}
	out := *g
	if g.Scopes != nil {
		out.Scopes = append([]string(nil), g.Scopes...)
	}
	out.ApprovedSignerValid = cloneBoolPtr(g.ApprovedSignerValid)
	out.LastReauthorizedAt = cloneTimePtr(g.LastReauthorizedAt)
	out.LastUsedAt = cloneTimePtr(g.LastUsedAt)
	out.EndedAt = cloneTimePtr(g.EndedAt)
	out.MigratedAt = cloneTimePtr(g.MigratedAt)
	return out
}

func nullInt64FromTime(t *time.Time) sql.NullInt64 {
	if t == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: t.UnixMilli(), Valid: true}
}

func nullInt64FromBool(b *bool) sql.NullInt64 {
	if b == nil {
		return sql.NullInt64{}
	}
	v := int64(0)
	if *b {
		v = 1
	}
	return sql.NullInt64{Int64: v, Valid: true}
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

func insertGrantTx(tx *sql.Tx, g *Grant) error {
	_, err := tx.Exec(`INSERT INTO client_grants (
		id, client_type, client_id, label, display_name, client_version,
		token_hash, token_hint, scopes,
		approved_exe, approved_signer, approved_signer_valid, approved_parent,
		first_authorized_at, last_reauthorized_at, reauthorize_count,
		last_used_at, last_used_exe, expires_policy,
		status, ended_at, end_reason, migrated, migrated_at
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		g.ID, g.ClientType, g.ClientID, g.Label, g.DisplayName, g.ClientVersion,
		g.TokenHash, g.TokenHint, strings.Join(g.Scopes, ","),
		g.ApprovedExe, g.ApprovedSigner, nullInt64FromBool(g.ApprovedSignerValid), g.ApprovedParent,
		g.FirstAuthorizedAt.UnixMilli(), nullInt64FromTime(g.LastReauthorizedAt), g.ReauthorizeCount,
		nullInt64FromTime(g.LastUsedAt), g.LastUsedExe, g.ExpiresPolicy,
		g.Status, nullInt64FromTime(g.EndedAt), g.EndReason, boolToInt(g.Migrated), nullInt64FromTime(g.MigratedAt),
	)
	return err
}

func insertEventTx(tx *sql.Tx, at time.Time, grantID, kind, detail string) error {
	if _, err := tx.Exec(
		`INSERT INTO client_grant_events(at, grant_id, kind, detail) VALUES (?, ?, ?, ?)`,
		at.UnixMilli(), grantID, kind, detail,
	); err != nil {
		return err
	}
	return trimEventsTx(tx)
}

func trimEventsTx(tx *sql.Tx) error {
	var count int
	if err := tx.QueryRow(`SELECT COUNT(1) FROM client_grant_events`).Scan(&count); err != nil {
		return err
	}
	if count <= MaxEvents {
		return nil
	}
	_, err := tx.Exec(
		`DELETE FROM client_grant_events WHERE id NOT IN (
			SELECT id FROM client_grant_events ORDER BY id DESC LIMIT ?
		)`,
		MaxEvents,
	)
	return err
}
