//go:build darwin

package app

/*
#cgo LDFLAGS: -framework Security -framework CoreFoundation
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <stdlib.h>

static CFStringRef copyCFString(const char *buf, CFIndex len) {
    return CFStringCreateWithBytes(kCFAllocatorDefault, (const UInt8 *)buf, len, kCFStringEncodingUTF8, false);
}

static CFDictionaryRef createGenericPasswordQuery(CFStringRef service, CFStringRef account, CFBooleanRef returnData, CFStringRef matchLimit) {
    const void *keys[5];
    const void *values[5];
    CFIndex count = 0;

    keys[count] = kSecClass;
    values[count] = kSecClassGenericPassword;
    count++;

    keys[count] = kSecAttrService;
    values[count] = service;
    count++;

    keys[count] = kSecAttrAccount;
    values[count] = account;
    count++;

    if (returnData != NULL) {
        keys[count] = kSecReturnData;
        values[count] = returnData;
        count++;
    }
    if (matchLimit != NULL) {
        keys[count] = kSecMatchLimit;
        values[count] = matchLimit;
        count++;
    }
    return CFDictionaryCreate(kCFAllocatorDefault, keys, values, count,
                              &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
}

static OSStatus readCredential(const char *service, CFIndex serviceLen, const char *account, CFIndex accountLen, unsigned char **outBuf, CFIndex *outLen) {
    *outBuf = NULL;
    *outLen = 0;
    CFStringRef cfService = copyCFString(service, serviceLen);
    CFStringRef cfAccount = copyCFString(account, accountLen);
    if (cfService == NULL || cfAccount == NULL) {
        if (cfService != NULL) CFRelease(cfService);
        if (cfAccount != NULL) CFRelease(cfAccount);
        return errSecAllocate;
    }
    CFDictionaryRef query = createGenericPasswordQuery(cfService, cfAccount, kCFBooleanTrue, kSecMatchLimitOne);
    CFRelease(cfService);
    CFRelease(cfAccount);
    if (query == NULL) {
        return errSecAllocate;
    }
    CFTypeRef result = NULL;
    OSStatus status = SecItemCopyMatching(query, &result);
    CFRelease(query);
    if (status != errSecSuccess) {
        if (result != NULL) CFRelease(result);
        return status;
    }
    if (result == NULL || CFGetTypeID(result) != CFDataGetTypeID()) {
        if (result != NULL) CFRelease(result);
        return errSecInternalComponent;
    }
    CFDataRef data = (CFDataRef)result;
    CFIndex len = CFDataGetLength(data);
    unsigned char *buf = NULL;
    if (len > 0) {
        buf = (unsigned char *)malloc((size_t)len);
        if (buf == NULL) {
            CFRelease(result);
            return errSecAllocate;
        }
        CFDataGetBytes(data, CFRangeMake(0, len), buf);
    }
    CFRelease(result);
    *outBuf = buf;
    *outLen = len;
    return errSecSuccess;
}

static OSStatus writeCredential(const char *service, CFIndex serviceLen, const char *account, CFIndex accountLen, const char *data, CFIndex dataLen) {
    CFStringRef cfService = copyCFString(service, serviceLen);
    CFStringRef cfAccount = copyCFString(account, accountLen);
    CFDataRef cfData = CFDataCreate(kCFAllocatorDefault, (const UInt8 *)data, dataLen);
    if (cfService == NULL || cfAccount == NULL || cfData == NULL) {
        if (cfService != NULL) CFRelease(cfService);
        if (cfAccount != NULL) CFRelease(cfAccount);
        if (cfData != NULL) CFRelease(cfData);
        return errSecAllocate;
    }
    const void *addKeys[4] = { kSecClass, kSecAttrService, kSecAttrAccount, kSecValueData };
    const void *addVals[4] = { kSecClassGenericPassword, cfService, cfAccount, cfData };
    CFDictionaryRef addAttrs = CFDictionaryCreate(kCFAllocatorDefault, addKeys, addVals, 4,
                                                  &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    if (addAttrs == NULL) {
        CFRelease(cfService);
        CFRelease(cfAccount);
        CFRelease(cfData);
        return errSecAllocate;
    }
    OSStatus status = SecItemAdd(addAttrs, NULL);
    CFRelease(addAttrs);
    if (status == errSecDuplicateItem) {
        CFDictionaryRef matchQuery = createGenericPasswordQuery(cfService, cfAccount, NULL, NULL);
        const void *updKeys[1] = { kSecValueData };
        const void *updVals[1] = { cfData };
        CFDictionaryRef updAttrs = CFDictionaryCreate(kCFAllocatorDefault, updKeys, updVals, 1,
                                                      &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
        if (matchQuery == NULL || updAttrs == NULL) {
            if (matchQuery != NULL) CFRelease(matchQuery);
            if (updAttrs != NULL) CFRelease(updAttrs);
            CFRelease(cfService);
            CFRelease(cfAccount);
            CFRelease(cfData);
            return errSecAllocate;
        }
        status = SecItemUpdate(matchQuery, updAttrs);
        CFRelease(matchQuery);
        CFRelease(updAttrs);
    }
    CFRelease(cfService);
    CFRelease(cfAccount);
    CFRelease(cfData);
    return status;
}
*/
import "C"

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"math"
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
	cAccount := C.CString(account)
	defer C.free(unsafe.Pointer(cAccount))
	var cSecret unsafe.Pointer
	if len(plain) > 0 {
		cSecret = C.CBytes([]byte(plain))
		defer C.free(cSecret)
	}
	status := C.writeCredential(cService, C.CFIndex(len(svc)), cAccount, C.CFIndex(len(account)), (*C.char)(cSecret), C.CFIndex(len(plain)))
	if status != C.errSecSuccess {
		return errors.New("credential_store_failed")
	}
	return nil
}

func mapKeychainReadStatus(status int32) error {
	switch status {
	case C.errSecSuccess:
		return nil
	case C.errSecItemNotFound:
		return errCredentialNotFound
	case C.errSecInteractionNotAllowed, C.errSecAuthFailed:
		return errCredentialLocked
	default:
		return errCredentialDecryptFailed
	}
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
	cAccount := C.CString(account)
	defer C.free(unsafe.Pointer(cAccount))
	var outBuf *C.uchar
	var outLen C.CFIndex
	status := C.readCredential(cService, C.CFIndex(len(svc)), cAccount, C.CFIndex(len(account)), &outBuf, &outLen)
	if err := mapKeychainReadStatus(int32(status)); err != nil {
		return "", err
	}
	if outBuf != nil {
		defer C.free(unsafe.Pointer(outBuf))
	}
	if outLen < 0 || outLen > math.MaxInt32 {
		return "", errCredentialDecryptFailed
	}
	if outLen == 0 {
		return "", nil
	}
	return C.GoStringN((*C.char)(unsafe.Pointer(outBuf)), C.int(outLen)), nil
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
