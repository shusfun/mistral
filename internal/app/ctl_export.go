package app

import (
	"errors"
	"fmt"
	"os"
)

// CtlResolveDataDir resolves the mistral data directory (empty defaults to os.UserConfigDir()/mistral).
func CtlResolveDataDir(dir string) (string, error) {
	return resolveDataDir(dir)
}

// CtlInstanceAddr reads the listening address recorded in <dir>/instance.json.
// When instance.json does not exist, the returned error wraps os.ErrNotExist.
func CtlInstanceAddr(dir string) (string, error) {
	rec, err := readInstanceRecord(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("instance record missing: %w", err)
		}
		return "", err
	}
	return rec.Addr, nil
}

// CtlAdminToken loads the admin API token for dir using the same credential logic as mistral.
func CtlAdminToken(dir string, pluginMode bool) (string, error) {
	return loadSecretsTokenForConnect(dir, pluginMode)
}
