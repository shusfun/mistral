//go:build !windows && !darwin

package app

import "errors"

func useKeychainStore() bool { return false }
func useDPAPIStore() bool    { return false }

func readKeychainItem(_, _ string) (string, error) {
	return "", errors.New("credential_store_unsupported")
}

func writeKeychainItem(_, _, _ string) error {
	return errors.New("credential_store_unsupported")
}

func deleteKeychainItem(_, _ string) error {
	return nil
}

func protectDPAPIValue(_ string) (string, error) {
	return "", errors.New("credential_store_unsupported")
}

func unprotectDPAPIValue(_ string) (string, error) {
	return "", errors.New("credential_store_unsupported")
}

func protectSecretForMode(plain string, pluginMode bool) (string, error) {
	if pluginMode || plain == "" {
		return plain, nil
	}
	return "", errors.New("credential_store_unsupported")
}

func unprotectSecretForMode(stored string, pluginMode bool) (string, bool, error) {
	if pluginMode || stored == "" {
		return stored, false, nil
	}
	return "", false, errors.New("credential_store_unsupported")
}
