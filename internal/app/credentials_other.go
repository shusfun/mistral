//go:build !windows && !darwin

package app

import "errors"

func protectSecretForMode(plain string, _ bool) (string, error) {
	if plain == "" {
		return "", nil
	}
	return "", errors.New("credential_store_unsupported")
}

func unprotectSecretForMode(stored string, _ bool) (string, bool, error) {
	if stored == "" {
		return "", false, nil
	}
	return "", false, errors.New("credential_store_unsupported")
}
