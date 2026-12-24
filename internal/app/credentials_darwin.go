//go:build darwin

package app

/*
#cgo LDFLAGS: -framework Security -framework CoreFoundation
#include <Security/Security.h>
#include <stdlib.h>
#include <string.h>
static OSStatus readCredential(const char *service, const char *account, UInt32 accountLen, UInt32 *len, void **data) {
    return SecKeychainFindGenericPassword(NULL, (UInt32)strlen(service), service, accountLen, account, len, data, NULL);
}
static OSStatus writeCredential(const char *service, const char *account, UInt32 accountLen, const char *data, UInt32 len) {
    return SecKeychainAddGenericPassword(NULL, (UInt32)strlen(service), service, accountLen, account, len, data, NULL);
}
*/
import "C"

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"sync"
	"unsafe"

	"github.com/shusfun/mistral/internal/safefs"
)

var (
	testKeychainMu  sync.Mutex
	testKeychain    = map[string]string{}
	testKeychainErr = map[string]error{}

	errCredentialNotFound      = errors.New("credential_not_found")
	errCredentialLocked        = errors.New("credential_interaction_not_allowed")
	errCredentialDecryptFailed = errors.New("credential_decrypt_failed")
)

const (
	standaloneKeychainService = "com.shusfun.mistral.credentials"
	pluginKeychainService     = "com.shusfun.mistral.plugin.credentials"
)

func writeKeychainItem(svc, account, plain string) error {
	if safefs.IsTestMode() {
		testKeychainMu.Lock()
		testKeychain[svc+"\x00"+account] = plain
		testKeychainMu.Unlock()
		return nil
	}
	cService := C.CString(svc)
	defer C.free(unsafe.Pointer(cService))
	name := C.CString(account)
	defer C.free(unsafe.Pointer(name))
	secret := C.CString(plain)
	defer C.free(unsafe.Pointer(secret))
	status := C.writeCredential(cService, name, C.UInt32(len(account)), secret, C.UInt32(len(plain)))
	if status != C.errSecSuccess && status != C.errSecDuplicateItem {
		return errors.New("credential_store_failed")
	}
	return nil
}

func readKeychainItem(svc, account string) (string, error) {
	if safefs.IsTestMode() {
		testKeychainMu.Lock()
		forcedErr, hasErr := testKeychainErr[svc+"\x00"+account]
		val, ok := testKeychain[svc+"\x00"+account]
		testKeychainMu.Unlock()
		if hasErr {
			return "", forcedErr
		}
		if !ok {
			return "", errCredentialNotFound
		}
		return val, nil
	}
	cService := C.CString(svc)
	defer C.free(unsafe.Pointer(cService))
	name := C.CString(account)
	defer C.free(unsafe.Pointer(name))
	var size C.UInt32
	var data unsafe.Pointer
	status := C.readCredential(cService, name, C.UInt32(len(account)), &size, &data)
	switch status {
	case C.errSecSuccess:
		defer C.SecKeychainItemFreeContent(nil, data)
		return C.GoStringN((*C.char)(data), C.int(size)), nil
	case C.errSecItemNotFound:
		return "", errCredentialNotFound
	case C.errSecInteractionNotAllowed:
		return "", errCredentialLocked
	default:
		return "", errCredentialDecryptFailed
	}
}

func protectSecretForMode(plain string, pluginMode bool) (string, error) {
	if plain == "" {
		return "", nil
	}
	svc := standaloneKeychainService
	if pluginMode {
		svc = pluginKeychainService
	}
	sum := sha256.Sum256([]byte(plain))
	account := hex.EncodeToString(sum[:])
	if err := writeKeychainItem(svc, account, plain); err != nil {
		return "", err
	}
	return "keychain:" + account, nil
}

func unprotectSecretForMode(stored string, pluginMode bool) (string, bool, error) {
	if stored == "" {
		return "", false, nil
	}
	if !strings.HasPrefix(stored, "keychain:") {
		if strings.HasPrefix(stored, "dpapi:") {
			return "", false, errors.New("credential_decrypt_failed")
		}
		return stored, false, nil // Legacy values migrate on the next save.
	}
	account := strings.TrimPrefix(stored, "keychain:")
	if len(account) != 64 {
		return "", false, errors.New("credential_decrypt_failed")
	}
	svc := standaloneKeychainService
	if pluginMode {
		svc = pluginKeychainService
	}
	val, err := readKeychainItem(svc, account)
	if err == nil {
		return val, false, nil
	}
	if pluginMode && errors.Is(err, errCredentialNotFound) {
		legacyVal, legacyErr := readKeychainItem(standaloneKeychainService, account)
		if legacyErr == nil {
			if wErr := writeKeychainItem(pluginKeychainService, account, legacyVal); wErr != nil {
				return "", false, wErr
			}
			return legacyVal, true, nil
		}
		return "", false, legacyErr
	}
	return "", false, err
}
