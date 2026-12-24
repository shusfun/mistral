//go:build !windows && !darwin

package app

import "errors"

func protectSecretForMode(plain string, _ bool) (string, error) {
	if plain == "" {
		return "", nil
	}
	return "", errors.New("credential_store_unsupported")
}

func unprotectSecretForMode(stored string, _ bool) (string, error) {
	if stored == "" {
		return "", nil
	}
	return "", errors.New("credential_store_unsupported")
}
