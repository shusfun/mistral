//go:build windows

package app

import (
	"encoding/base64"
	"errors"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

func useKeychainStore() bool { return false }
func useDPAPIStore() bool    { return true }

func readKeychainItem(_, _ string) (string, error) {
	return "", errCredentialNotFound
}

func writeKeychainItem(_, _, _ string) error {
	return errors.New("credential_store_unsupported")
}

func deleteKeychainItem(_, _ string) error {
	return nil
}

func protectDPAPIValue(plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	if strings.HasPrefix(plain, "dpapi:") {
		return plain, nil
	}
	return runCredentialOpWithTimeout(credentialOpTimeout, func() (string, error) {
		raw := []byte(plain)
		in := windows.DataBlob{
			Size: uint32(len(raw)),
			Data: &raw[0],
		}
		var out windows.DataBlob
		if err := windows.CryptProtectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
			return "", err
		}
		defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
		enc := unsafe.Slice(out.Data, out.Size)
		copied := make([]byte, len(enc))
		copy(copied, enc)
		return "dpapi:" + base64.StdEncoding.EncodeToString(copied), nil
	})
}

func unprotectDPAPIValue(stored string) (string, error) {
	if stored == "" {
		return "", nil
	}
	enc, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(stored, "dpapi:"))
	if err != nil || len(enc) == 0 {
		return "", errCredentialDecryptFailed
	}
	return runCredentialOpWithTimeout(credentialOpTimeout, func() (string, error) {
		in := windows.DataBlob{
			Size: uint32(len(enc)),
			Data: &enc[0],
		}
		var out windows.DataBlob
		if err := windows.CryptUnprotectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
			return "", errCredentialDecryptFailed
		}
		defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
		dec := unsafe.Slice(out.Data, out.Size)
		return string(dec), nil
	})
}

func protectSecretForMode(plain string, pluginMode bool) (string, error) {
	return protectSecretForAccount(plain, fixedKeychainAccountToken, pluginMode, getCredentialHooks())
}

func unprotectSecretForMode(stored string, pluginMode bool) (string, bool, error) {
	if pluginMode && isProtectedSecretRef(stored) {
		return stored, false, nil
	}
	val, migrated, _, err := resolveProtectedRef(stored, pluginMode, getCredentialHooks())
	return val, migrated, err
}

func diskFreeBytes(dir string) (uint64, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return 0, err
	}
	ptr, err := windows.UTF16PtrFromString(abs)
	if err != nil {
		return 0, err
	}
	var freeAvail, totalBytes, totalFree uint64
	if err := windows.GetDiskFreeSpaceEx(ptr, &freeAvail, &totalBytes, &totalFree); err != nil {
		return 0, err
	}
	return freeAvail, nil
}

func lockFileExclusive(path string) (func(), error) {
	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(
		ptr,
		windows.GENERIC_READ|windows.GENERIC_WRITE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_ALWAYS,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		return nil, err
	}
	var ol windows.Overlapped
	if err := windows.LockFileEx(h, windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &ol); err != nil {
		_ = windows.CloseHandle(h)
		return nil, errors.New("data_dir_locked")
	}
	return func() {
		var unlockOl windows.Overlapped
		_ = windows.UnlockFileEx(h, 0, 1, 0, &unlockOl)
		_ = windows.CloseHandle(h)
	}, nil
}

// restrictFileToCurrentUser sets a protected DACL granting full access only to the current process user SID.
func restrictFileToCurrentUser(path string) error {
	tu, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	sddl := "D:P(A;;FA;;;" + tu.User.Sid.String() + ")"
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		dacl,
		nil,
	)
}
