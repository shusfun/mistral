package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/update"
)

// ErrPendingRestart signals that an update package is verified and staged,
// waiting for the user to trigger POST /api/v1/update/restart.
var ErrPendingRestart = errors.New("pending_restart")

// ErrAlreadyCurrent signals that an update check found no newer release to install.
var ErrAlreadyCurrent = errors.New("already_current")

const pendingRestartFile = "pending-restart.json"

var controlledErrorCodeRe = regexp.MustCompile(`^[a-z0-9_]+$`)

var urlUserinfoRe = regexp.MustCompile(`(https?://)[^/@\s]+@`)
var secretQueryRe = regexp.MustCompile(`(?i)([?&](?:token|key|api_key|apikey|access_token|secret)=)[^&\s]+`)
var bearerRe = regexp.MustCompile(`(?i)(bearer\s+)[^\s"',;]+`)

func sanitizeErrorDetail(raw string, secrets ...string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	for _, secret := range secrets {
		if secret != "" {
			s = strings.ReplaceAll(s, secret, "[redacted]")
		}
	}
	s = urlUserinfoRe.ReplaceAllString(s, "${1}[redacted]@")
	s = secretQueryRe.ReplaceAllString(s, "${1}[redacted]")
	s = bearerRe.ReplaceAllString(s, "${1}[redacted]")
	if utf8.RuneCountInString(s) > 200 {
		runes := []rune(s)
		s = string(runes[:200])
	}
	return s
}

func (a *App) collectSecrets() []string {
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	secrets := make([]string, 0, len(root.config.Channels)+len(root.config.ClientTokens)+1)
	if root.config.Token != "" {
		secrets = append(secrets, root.config.Token)
	}
	for _, ch := range root.config.Channels {
		if ch.APIKey != "" {
			secrets = append(secrets, ch.APIKey)
		}
	}
	for _, g := range root.config.ClientTokens {
		if g.Token != "" {
			secrets = append(secrets, g.Token)
		}
	}
	return secrets
}

func (a *App) sanitizeDetail(raw string) string {
	return sanitizeErrorDetail(raw, a.collectSecrets()...)
}

func failDetail(w http.ResponseWriter, status int, code, detail string) {
	payload := map[string]string{"code": code}
	if detail != "" {
		payload["detail"] = detail
	}
	writeJSON(w, status, map[string]any{"error": payload})
}

func isControlledErrorCode(code string) bool {
	return len(code) > 0 && len(code) <= 64 && controlledErrorCodeRe.MatchString(code)
}

func normalizeUpdateStep(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "checking":
		return "checking"
	case "downloading", "switching_source", "retrying":
		return "downloading"
	case "verifying":
		return "verifying"
	case "extracting", "installing":
		return "extracting"
	case "ready_to_restart", "update_ready":
		return "ready_to_restart"
	case "already_current":
		return "already_current"
	default:
		return "downloading"
	}
}

// exclusiveTaskConflict returns the first running operation that conflicts
// with starting nextKind. Non-running states (including pending_restart) never
// block new tasks.
func (a *App) exclusiveTaskConflict(nextKind string) (Operation, bool) {
	root := a.root()
	ops := root.operationSnapshot()
	for _, op := range ops {
		if op.State != "running" {
			continue
		}
		if nextKind == "update" {
			return op, true
		}
		switch nextKind {
		case "install", "ocr_install", "fallback_cpu":
			if op.Kind == "install" || op.Kind == "ocr_install" || op.Kind == "update" || op.Kind == "fallback_cpu" || op.Kind == "import" {
				return op, true
			}
		case "storage_cleanup":
			if op.Kind == "install" || op.Kind == "ocr_install" || op.Kind == "import" || op.Kind == "prepare" || op.Kind == "update" || op.Kind == "fallback_cpu" {
				return op, true
			}
		}
	}
	return Operation{}, false
}

func failTaskConflict(w http.ResponseWriter, op Operation) {
	writeJSON(w, http.StatusConflict, map[string]any{
		"error": map[string]any{
			"code":          "installation_in_progress",
			"conflict_kind": op.Kind,
			"conflict_id":   op.ID,
		},
	})
}

type pendingRestartRecord struct {
	Version     string `json:"version"`
	Mode        string `json:"mode"` // "desktop" | "web"
	OperationID string `json:"operation_id,omitempty"`
	Target      string `json:"target,omitempty"`
	Staged      string `json:"staged,omitempty"`
	Helper      string `json:"helper,omitempty"`
	Request     string `json:"request,omitempty"`
	Archive     string `json:"archive,omitempty"`
}

func (a *App) pendingRestartPath() string {
	return filepath.Join(a.root().dataDir, "updates", pendingRestartFile)
}

func (a *App) savePendingRestart(rec pendingRestartRecord) error {
	path := a.pendingRestartPath()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := writeSyncedFile(tmp, b, 0600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

func (a *App) loadPendingRestart() (pendingRestartRecord, bool) {
	var rec pendingRestartRecord
	b, err := os.ReadFile(a.pendingRestartPath())
	if err != nil {
		return rec, false
	}
	if json.Unmarshal(b, &rec) != nil || rec.Version == "" {
		return rec, false
	}
	return rec, true
}

func (a *App) clearPendingRestart() {
	_ = os.Remove(a.pendingRestartPath())
}

func isPendingRestartValid(rec pendingRestartRecord) bool {
	if rec.Version == "" || !update.IsNewer(Version, rec.Version) {
		return false
	}
	if rec.Staged == "" {
		return false
	}
	if _, err := os.Stat(rec.Staged); err != nil {
		return false
	}
	if rec.Mode == "web" {
		if rec.Helper == "" || rec.Request == "" {
			return false
		}
		if _, err := os.Stat(rec.Helper); err != nil {
			return false
		}
		if _, err := os.Stat(rec.Request); err != nil {
			return false
		}
	}
	return true
}

func (a *App) restorePendingRestart() bool {
	// 一次性历史数据迁移：旧版本 InstallUpdate 丢弃了 CheckUpdate 的结果，导致已是最新时误记为
	// failed ("updater: no pending release")。升级启动时统一改回 success/already_current。
	migrated := false
	for i := range a.operations {
		op := &a.operations[i]
		if op.Kind == "update" && op.State == "failed" && strings.Contains(strings.ToLower(op.Detail), "no pending release") {
			op.State = "success"
			op.Step = "already_current"
			op.Error = ""
			op.Detail = ""
			op.AssetKind = "update"
			if op.AssetID == "" {
				op.AssetID = Version
			}
			migrated = true
		}
	}
	rec, ok := a.loadPendingRestart()
	if !ok {
		changed := migrated
		for i := range a.operations {
			if a.operations[i].Kind == "update" && a.operations[i].State == "pending_restart" {
				a.operations[i].State = "cancelled"
				changed = true
			}
		}
		return changed
	}
	if !isPendingRestartValid(rec) {
		a.clearPendingRestart()
		newState := "cancelled"
		if rec.Version != "" && !update.IsNewer(Version, rec.Version) {
			newState = "success"
		}
		changed := migrated
		for i := range a.operations {
			if a.operations[i].Kind == "update" && a.operations[i].State == "pending_restart" {
				a.operations[i].State = newState
				changed = true
			}
		}
		return changed
	}
	for i := range a.operations {
		if a.operations[i].Kind == "update" && (a.operations[i].ID == rec.OperationID || a.operations[i].State == "pending_restart") {
			changed := migrated || a.operations[i].State != "pending_restart" || a.operations[i].Step != "ready_to_restart"
			a.operations[i].State = "pending_restart"
			a.operations[i].Step = "ready_to_restart"
			a.operations[i].Error = ""
			return changed
		}
	}
	id := rec.OperationID
	if id == "" {
		id = randomToken()[:16]
	}
	a.operations = append(a.operations, Operation{
		ID:        id,
		Kind:      "update",
		State:     "pending_restart",
		Step:      "ready_to_restart",
		AssetID:   rec.Version,
		AssetKind: "update",
	})
	if len(a.operations) > 50 {
		a.operations = a.operations[len(a.operations)-50:]
	}
	return true
}
