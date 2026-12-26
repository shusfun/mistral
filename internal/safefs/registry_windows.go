//go:build windows

package safefs

import (
	"errors"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows/registry"
)

var (
	modAdvapi32        = syscall.NewLazyDLL("advapi32.dll")
	procRegCreateKeyEx = modAdvapi32.NewProc("RegCreateKeyExW")
	procRegSetValueEx  = modAdvapi32.NewProc("RegSetValueExW")
	procRegDeleteValue = modAdvapi32.NewProc("RegDeleteValueW")
	procRegCloseKey    = modAdvapi32.NewProc("RegCloseKey")
)

const (
	hkeyCurrentUser = uintptr(0x80000001)
	keyWriteAccess  = 0x20006
	regSZ           = 1
	errorFileNotFnd = 2
)

func OpenRegistryKeyWrite(k registry.Key, path string, access uint32) (registry.Key, error) {
	if IsPluginMode() && isWindowsRunKeyPath(path) {
		return 0, ErrPluginModeAutostartBlocked
	}
	if err := ValidateRegistryWrite(); err != nil {
		return 0, err
	}
	return registry.OpenKey(k, path, access)
}

func OpenRegistryKeySetValue(k registry.Key, path string) (registry.Key, error) {
	return OpenRegistryKeyWrite(k, path, registry.SET_VALUE)
}

func SetRegistryStringValue(k registry.Key, name, value string) error {
	if err := ValidateRegistryWrite(); err != nil {
		return err
	}
	return k.SetStringValue(name, value)
}

func DeleteRegistryValue(k registry.Key, name string) error {
	if err := ValidateRegistryWrite(); err != nil {
		return err
	}
	return k.DeleteValue(name)
}

func SetWindowsRunValue(subKey, valueName, value string, enabled bool) error {
	if IsPluginMode() {
		return ErrPluginModeAutostartBlocked
	}
	if err := ValidateRegistryWrite(); err != nil {
		return err
	}
	subKeyPtr, err := syscall.UTF16PtrFromString(subKey)
	if err != nil {
		return errors.New("autostart_failed")
	}
	var hKey uintptr
	var disp uint32
	ret, _, _ := procRegCreateKeyEx.Call(
		hkeyCurrentUser,
		uintptr(unsafe.Pointer(subKeyPtr)),
		0,
		0,
		0,
		keyWriteAccess,
		0,
		uintptr(unsafe.Pointer(&hKey)),
		uintptr(unsafe.Pointer(&disp)),
	)
	if ret != 0 {
		return errors.New("autostart_failed")
	}
	defer procRegCloseKey.Call(hKey)

	valNamePtr, err := syscall.UTF16PtrFromString(valueName)
	if err != nil {
		return errors.New("autostart_failed")
	}
	if !enabled {
		dRet, _, _ := procRegDeleteValue.Call(hKey, uintptr(unsafe.Pointer(valNamePtr)))
		if dRet != 0 && dRet != errorFileNotFnd {
			return errors.New("autostart_failed")
		}
		return nil
	}
	utf16Val, err := syscall.UTF16FromString(value)
	if err != nil {
		return errors.New("autostart_failed")
	}
	sRet, _, _ := procRegSetValueEx.Call(
		hKey,
		uintptr(unsafe.Pointer(valNamePtr)),
		0,
		regSZ,
		uintptr(unsafe.Pointer(&utf16Val[0])),
		uintptr(len(utf16Val)*2),
	)
	if sRet != 0 {
		return errors.New("autostart_failed")
	}
	return nil
}
