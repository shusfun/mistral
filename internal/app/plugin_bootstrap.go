package app

import (
	"crypto/subtle"
	"net"
	"net/http"
	"path/filepath"
	"strings"

	"github.com/shusfun/mistral/internal/safefs"
)

const (
	pluginBootstrapKeyFile   = "plugin-manage.key"
	pluginBootstrapKeyHeader = "X-Mistral-Bootstrap-Key"
	pluginDefaultIdleMinutes = 10
)

func (a *App) ensurePluginBootstrapKey() error {
	root := a.root()
	root.mu.Lock()
	existing := root.pluginBootstrapKey
	dataDir := root.dataDir
	root.mu.Unlock()
	if existing != "" {
		return nil
	}

	key := randomToken()
	target := filepath.Join(dataDir, pluginBootstrapKeyFile)
	tmp := target + "." + randomToken()[:12] + ".tmp"
	defer func() { _ = safefs.Remove(tmp) }()
	if err := writeSyncedFile(tmp, []byte(key+"\n"), 0600); err != nil {
		return err
	}
	if err := restrictFileToCurrentUser(tmp); err != nil {
		return err
	}
	if err := safefs.Rename(tmp, target); err != nil {
		return err
	}

	root.mu.Lock()
	root.pluginBootstrapKey = key
	root.mu.Unlock()
	return nil
}

func (a *App) removePluginBootstrapKey() {
	root := a.root()
	root.mu.Lock()
	dataDir := root.dataDir
	root.pluginBootstrapKey = ""
	root.mu.Unlock()
	if dataDir != "" {
		_ = safefs.Remove(filepath.Join(dataDir, pluginBootstrapKeyFile))
	}
}

func isLoopbackRemoteAddr(remoteAddr string) bool {
	if remoteAddr == "" {
		return false
	}
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(strings.TrimSpace(host))
	return ip != nil && ip.IsLoopback()
}

func (a *App) verifyPluginBootstrapKey(r *http.Request) bool {
	root := a.root()
	root.mu.Lock()
	pluginMode := root.pluginMode
	expected := root.pluginBootstrapKey
	root.mu.Unlock()
	if !pluginMode || expected == "" {
		return false
	}
	if !isLoopbackRemoteAddr(r.RemoteAddr) {
		return false
	}
	provided := strings.TrimSpace(r.Header.Get(pluginBootstrapKeyHeader))
	if provided == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

// sessionCode issues a short-lived single-use #exchange=<code> path.
// It accepts either standard manager authentication or (in plugin mode only)
// the ephemeral loopback-only bootstrap key written to dataDir.
func (a *App) sessionCode(w http.ResponseWriter, r *http.Request) {
	if !a.authorized(r) && !a.verifyPluginBootstrapKey(r) {
		fail(w, http.StatusUnauthorized, "invalid_token")
		return
	}
	code := a.root().issueExchangeCode()
	writeJSON(w, http.StatusOK, map[string]string{
		"code": code,
		"path": "/manage/#exchange=" + code,
	})
}
