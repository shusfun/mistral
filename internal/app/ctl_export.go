package app

import (
	"net/url"
	"os"
	"strings"
)

const DefaultListenAddr = "127.0.0.1:19820"

// CtlResolveDataDir resolves the mistral Berth plugin data directory.
func CtlResolveDataDir(dir string) (string, error) {
	return resolveDataDir(dir)
}

// CtlServiceAddr returns the loopback host:port for the managed mistral service
// from BERTH_SVC_INFER_URL when set, falling back to DefaultListenAddr.
func CtlServiceAddr() string {
	if raw := strings.TrimSpace(os.Getenv("BERTH_SVC_INFER_URL")); raw != "" {
		if u, err := url.Parse(raw); err == nil && u.Host != "" {
			return u.Host
		}
	}
	return DefaultListenAddr
}

// CtlAdminToken loads the admin API token from <dir>/secrets.json (schema 2).
func CtlAdminToken(dir string) (string, error) {
	return loadSecretsTokenForConnect(dir)
}
