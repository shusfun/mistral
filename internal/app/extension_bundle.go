package app

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/safefs"
)

//go:embed all:extdist
var bundledExtensionFS embed.FS

type ExtensionGrant struct {
	ID          string    `json:"id"`
	ExtensionID string    `json:"extension_id"`
	Token       string    `json:"token"`
	Label       string    `json:"label,omitempty"`
	CreatedAt   time.Time `json:"created_at"`
}

type PairingTicket struct {
	RequestID   string    `json:"request_id"`
	Code        string    `json:"code"`
	ExtensionID string    `json:"extension_id"`
	Version     string    `json:"version,omitempty"`
	Status      string    `json:"status"` // "pending" | "approved" | "rejected"
	IssuedToken string    `json:"-"`
	CreatedAt   time.Time `json:"created_at"`
	ExpiresAt   time.Time `json:"expires_at"`
}

func resolveExtensionInstallDir(dataDir string) string {
	if runtime.GOOS == "windows" {
		if localAppData := os.Getenv("LOCALAPPDATA"); localAppData != "" {
			return filepath.Join(localAppData, "mistral", "extension")
		}
	}
	if cfgDir, err := os.UserConfigDir(); err == nil && cfgDir != "" {
		return filepath.Join(cfgDir, "mistral", "extension")
	}
	return filepath.Join(dataDir, "extension")
}

func computeBundledExtensionVersion() (string, bool) {
	manifestBytes, err := bundledExtensionFS.ReadFile("extdist/manifest.json")
	if err != nil {
		return "", false
	}
	var parsed struct {
		Version string `json:"version"`
	}
	_ = json.Unmarshal(manifestBytes, &parsed)
	ver := strings.TrimSpace(parsed.Version)
	if ver == "" {
		ver = strings.TrimPrefix(Version, "v")
	}

	var files []string
	_ = fs.WalkDir(bundledExtensionFS, "extdist", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if filepath.Base(p) == ".keep" {
			return nil
		}
		files = append(files, p)
		return nil
	})
	sort.Strings(files)
	h := sha256.New()
	for _, f := range files {
		b, _ := bundledExtensionFS.ReadFile(f)
		_, _ = h.Write([]byte(f))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write(b)
	}
	return ver + "-" + hex.EncodeToString(h.Sum(nil))[:12], true
}

func (a *App) SyncBundledExtension(targetDir string) {
	if targetDir == "" {
		if a.isPluginMode() {
			return
		}
		targetDir = resolveExtensionInstallDir(a.dataDir)
	}
	a.mu.Lock()
	a.extensionInstallDir = targetDir
	a.mu.Unlock()

	bundleVer, hasBundle := computeBundledExtensionVersion()
	if !hasBundle {
		return
	}
	a.mu.Lock()
	a.extensionBundleVer = bundleVer
	a.mu.Unlock()

	markerPath := filepath.Join(targetDir, ".bundle-version")
	if existing, err := os.ReadFile(markerPath); err == nil && strings.TrimSpace(string(existing)) == bundleVer {
		if _, mErr := os.Stat(filepath.Join(targetDir, "manifest.json")); mErr == nil {
			return
		}
	}

	parentDir := filepath.Dir(targetDir)
	if err := os.MkdirAll(parentDir, 0755); err != nil {
		return
	}
	stageDir := filepath.Join(parentDir, ".extension-stage-"+randomToken()[:8])
	_ = safefs.RemoveAll(stageDir)
	if err := os.MkdirAll(stageDir, 0755); err != nil {
		return
	}
	writeErr := fs.WalkDir(bundledExtensionFS, "extdist", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel("extdist", p)
		if err != nil || rel == "." || filepath.Base(rel) == ".keep" {
			return nil
		}
		dest := filepath.Join(stageDir, rel)
		if d.IsDir() {
			return os.MkdirAll(dest, 0755)
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0755); err != nil {
			return err
		}
		b, err := bundledExtensionFS.ReadFile(p)
		if err != nil {
			return err
		}
		return writeSyncedFile(dest, b, 0644)
	})
	if writeErr != nil {
		_ = safefs.RemoveAll(stageDir)
		return
	}
	if err := writeSyncedFile(filepath.Join(stageDir, ".bundle-version"), []byte(bundleVer+"\n"), 0644); err != nil {
		_ = safefs.RemoveAll(stageDir)
		return
	}

	backupDir := targetDir + ".prev"
	_ = safefs.RemoveAll(backupDir)
	hadOld := false
	if _, err := os.Stat(targetDir); err == nil {
		if err := safefs.Rename(targetDir, backupDir); err == nil {
			hadOld = true
		} else {
			_ = safefs.RemoveAll(stageDir)
			return
		}
	}
	if err := safefs.Rename(stageDir, targetDir); err != nil {
		_ = safefs.RemoveAll(stageDir)
		if hadOld {
			_ = safefs.Rename(backupDir, targetDir)
		}
		return
	}
	if hadOld {
		_ = safefs.RemoveAll(backupDir)
	}
}

func (a *App) ExtensionDirectory() string {
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	if root.extensionInstallDir != "" {
		return root.extensionInstallDir
	}
	if root.pluginMode {
		return ""
	}
	return resolveExtensionInstallDir(root.dataDir)
}

func (a *App) ExtensionBundleVersion() string {
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	if root.extensionBundleVer != "" {
		return root.extensionBundleVer
	}
	return strings.TrimPrefix(Version, "v")
}

func OpenFolderInFileManager(dir string) error {
	if dir == "" {
		return errors.New("directory_missing")
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("explorer.exe", dir)
	case "darwin":
		cmd = exec.Command("open", dir)
	case "linux":
		cmd = exec.Command("xdg-open", dir)
	default:
		return errors.New("platform_unsupported")
	}
	setProcess(cmd)
	return cmd.Start()
}

func randomSixDigitCode() string {
	n, err := rand.Int(rand.Reader, big.NewInt(900000))
	if err != nil {
		return "100000"
	}
	return fmt.Sprintf("%06d", n.Int64()+100000)
}

func parseExtensionOriginID(r *http.Request) (string, bool) {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return "", false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "chrome-extension" || u.Host == "" {
		return "", false
	}
	return strings.ToLower(strings.TrimSpace(u.Host)), true
}

var extensionAllowedRoutes = map[string]bool{
	"/healthz":                   true,
	"/api/v1/status":             true,
	"/api/v1/events":             true,
	"/api/v1/manager/show":       true,
	"/api/v1/translate":          true,
	"/api/v1/translate/lookup":   true,
	"/api/v1/translate/stream":   true,
	"/api/v1/translate/priority": true,
	"/api/v1/revisions":          true,
	"/api/v1/revisions/history":  true,
	"/api/v1/extension/heartbeat": true,
}

func (a *App) authorizedExtensionToken(r *http.Request, bearer string) bool {
	if bearer == "" || !extensionAllowedRoutes[r.URL.Path] {
		return false
	}
	extID, hasExtOrigin := parseExtensionOriginID(r)
	if hasExtOrigin && !a.allowedExtensionID(extID) {
		return false
	}
	root := a.root()
	root.mu.Lock()
	grants := append([]ExtensionGrant(nil), root.config.ExtensionTokens...)
	root.mu.Unlock()
	for _, g := range grants {
		if g.Token == "" {
			continue
		}
		if hasExtOrigin && g.ExtensionID != "" && !strings.EqualFold(g.ExtensionID, extID) {
			continue
		}
		if subtle.ConstantTimeCompare([]byte(bearer), []byte(g.Token)) == 1 {
			root.mu.Lock()
			root.lastExtensionSeen = time.Now().UTC()
			root.mu.Unlock()
			return true
		}
	}
	return false
}

func (a *App) prunePairingsLocked() {
	now := time.Now().UTC()
	for id, t := range a.pendingPairings {
		if now.After(t.ExpiresAt) {
			delete(a.pendingPairings, id)
		}
	}
}

func (a *App) extensionPairRequest(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	extID, hasOrigin := parseExtensionOriginID(r)
	var body struct {
		ExtensionID string `json:"extension_id"`
		Version     string `json:"version"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024)).Decode(&body)
	if !hasOrigin {
		extID = strings.ToLower(strings.TrimSpace(body.ExtensionID))
	}
	if extID == "" || !root.allowedExtensionID(extID) {
		fail(w, 403, "origin_rejected")
		return
	}

	root.pairingMu.Lock()
	if root.pendingPairings == nil {
		root.pendingPairings = make(map[string]*PairingTicket)
	}
	root.prunePairingsLocked()
	var ticket *PairingTicket
	for _, existing := range root.pendingPairings {
		if existing.ExtensionID == extID && existing.Status == "pending" {
			ticket = existing
			break
		}
	}
	now := time.Now().UTC()
	if ticket == nil {
		const maxPendingPairings = 32
		if len(root.pendingPairings) >= maxPendingPairings {
			var oldestID string
			var oldestAt time.Time
			for id, item := range root.pendingPairings {
				if oldestID == "" || item.CreatedAt.Before(oldestAt) {
					oldestID = id
					oldestAt = item.CreatedAt
				}
			}
			if oldestID != "" {
				delete(root.pendingPairings, oldestID)
			}
		}
		ticket = &PairingTicket{
			RequestID:   randomToken()[:24],
			Code:        randomSixDigitCode(),
			ExtensionID: extID,
			Version:     strings.TrimSpace(body.Version),
			Status:      "pending",
			CreatedAt:   now,
			ExpiresAt:   now.Add(5 * time.Minute),
		}
		root.pendingPairings[ticket.RequestID] = ticket
	}
	resp := map[string]any{
		"request_id": ticket.RequestID,
		"code":       ticket.Code,
		"status":     ticket.Status,
		"expires_at": ticket.ExpiresAt,
	}
	root.pairingMu.Unlock()

	root.mu.Lock()
	root.lastExtensionSeen = now
	if body.Version != "" {
		root.lastExtensionVersion = strings.TrimSpace(body.Version)
	}
	d := root.desktop
	root.mu.Unlock()
	if d != nil {
		d.Show()
	}
	writeJSON(w, 200, resp)
}

func (a *App) extensionPairPoll(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	reqID := strings.TrimSpace(r.URL.Query().Get("request_id"))
	if reqID == "" {
		fail(w, 400, "invalid_request")
		return
	}
	extID, hasOrigin := parseExtensionOriginID(r)

	root.pairingMu.Lock()
	defer root.pairingMu.Unlock()
	root.prunePairingsLocked()
	t, ok := root.pendingPairings[reqID]
	if !ok {
		writeJSON(w, 200, map[string]any{"status": "expired"})
		return
	}
	if hasOrigin && t.ExtensionID != extID {
		fail(w, 403, "origin_rejected")
		return
	}
	switch t.Status {
	case "approved":
		tok := t.IssuedToken
		delete(root.pendingPairings, reqID)
		writeJSON(w, 200, map[string]any{
			"status":            "approved",
			"token":             tok,
			"extension_version": root.ExtensionBundleVersion(),
		})
	case "rejected":
		delete(root.pendingPairings, reqID)
		writeJSON(w, 200, map[string]any{"status": "rejected"})
	default:
		writeJSON(w, 200, map[string]any{
			"status":     "pending",
			"code":       t.Code,
			"expires_at": t.ExpiresAt,
		})
	}
}

func (a *App) extensionPairApprove(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var body struct {
		RequestID string `json:"request_id"`
	}
	if decode(w, r, &body) != nil || strings.TrimSpace(body.RequestID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	root.pairingMu.Lock()
	root.prunePairingsLocked()
	t, ok := root.pendingPairings[strings.TrimSpace(body.RequestID)]
	if !ok || t.Status != "pending" {
		root.pairingMu.Unlock()
		fail(w, 404, "pairing_not_found")
		return
	}
	newToken := randomToken()
	grant := ExtensionGrant{
		ID:          randomToken()[:12],
		ExtensionID: t.ExtensionID,
		Token:       newToken,
		Label:       "轻译 Chromium (" + t.ExtensionID[:8] + ")",
		CreatedAt:   time.Now().UTC(),
	}
	t.Status = "approved"
	t.IssuedToken = newToken
	root.pairingMu.Unlock()

	root.mu.Lock()
	filtered := make([]ExtensionGrant, 0, len(root.config.ExtensionTokens)+1)
	for _, existing := range root.config.ExtensionTokens {
		if !strings.EqualFold(existing.ExtensionID, grant.ExtensionID) {
			filtered = append(filtered, existing)
		}
	}
	filtered = append(filtered, grant)
	root.config.ExtensionTokens = filtered
	root.lastExtensionSeen = time.Now().UTC()
	root.mu.Unlock()

	if err := root.save(); err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "grant_id": grant.ID})
}

func (a *App) extensionPairReject(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var body struct {
		RequestID string `json:"request_id"`
	}
	if decode(w, r, &body) != nil || strings.TrimSpace(body.RequestID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	root.pairingMu.Lock()
	if t, ok := root.pendingPairings[strings.TrimSpace(body.RequestID)]; ok {
		t.Status = "rejected"
	}
	root.pairingMu.Unlock()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) extensionPairRevoke(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var body struct {
		ID string `json:"id"`
	}
	if decode(w, r, &body) != nil || strings.TrimSpace(body.ID) == "" {
		fail(w, 400, "invalid_json")
		return
	}
	root.mu.Lock()
	next := make([]ExtensionGrant, 0, len(root.config.ExtensionTokens))
	for _, g := range root.config.ExtensionTokens {
		if g.ID != body.ID && !strings.EqualFold(g.ExtensionID, body.ID) {
			next = append(next, g)
		}
	}
	root.config.ExtensionTokens = next
	root.mu.Unlock()
	if err := root.save(); err != nil {
		fail(w, 500, "settings_write_failed")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (a *App) extensionHeartbeat(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var body struct {
		Version string `json:"version"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body)
	root.mu.Lock()
	root.lastExtensionSeen = time.Now().UTC()
	if strings.TrimSpace(body.Version) != "" {
		root.lastExtensionVersion = strings.TrimSpace(body.Version)
	}
	cfg := root.config
	root.mu.Unlock()

	targetLang := cfg.DefaultTargetLang
	if targetLang == "" {
		targetLang = "zh-CN"
	}
	writeJSON(w, 200, map[string]any{
		"ok":                  true,
		"manager_version":     Version,
		"extension_version":   root.ExtensionBundleVersion(),
		"routing":             cfg.TranslateRouting,
		"default_target_lang": targetLang,
		"cloud_configured":    isCloudConfigured(cfg),
	})
}

func (a *App) extensionStatusSnapshot() map[string]any {
	root := a.root()
	root.pairingMu.Lock()
	root.prunePairingsLocked()
	pending := make([]PairingTicket, 0, len(root.pendingPairings))
	for _, t := range root.pendingPairings {
		if t.Status == "pending" {
			pending = append(pending, *t)
		}
	}
	root.pairingMu.Unlock()
	sort.Slice(pending, func(i, j int) bool { return pending[i].CreatedAt.Before(pending[j].CreatedAt) })

	root.mu.Lock()
	grants := make([]map[string]any, 0, len(root.config.ExtensionTokens))
	for _, g := range root.config.ExtensionTokens {
		grants = append(grants, map[string]any{
			"id":           g.ID,
			"extension_id": g.ExtensionID,
			"label":        g.Label,
			"created_at":   g.CreatedAt,
		})
	}
	seen := root.lastExtensionSeen
	extVer := root.lastExtensionVersion
	dir := root.extensionInstallDir
	pluginMode := root.pluginMode
	bundleVer := root.extensionBundleVer
	root.mu.Unlock()
	if dir == "" {
		if pluginMode {
			dir = ""
		} else {
			dir = resolveExtensionInstallDir(root.dataDir)
		}
	}
	if bundleVer == "" {
		bundleVer = strings.TrimPrefix(Version, "v")
	}
	var seenPtr *time.Time
	if !seen.IsZero() {
		cp := seen
		seenPtr = &cp
	}
	return map[string]any{
		"directory":         dir,
		"bundle_version":    bundleVer,
		"paired":            len(grants) > 0,
		"connected_recent":  !seen.IsZero() && time.Since(seen) < 5*time.Minute,
		"last_seen_at":      seenPtr,
		"reported_version":  extVer,
		"grants":            grants,
		"pending_pairings":  pending,
	}
}
