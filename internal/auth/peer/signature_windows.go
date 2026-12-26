//go:build windows

package peer

import (
	"encoding/hex"
	"errors"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

func boolPtr(v bool) *bool {
	return &v
}

func verifySignature(path string) (string, *bool) {
	if path == "" {
		return "", nil
	}
	pathPtr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", nil
	}

	fi := &windows.WinTrustFileInfo{
		Size:     uint32(unsafe.Sizeof(windows.WinTrustFileInfo{})),
		FilePath: pathPtr,
	}
	data := &windows.WinTrustData{
		Size:                            uint32(unsafe.Sizeof(windows.WinTrustData{})),
		UIChoice:                        windows.WTD_UI_NONE,
		RevocationChecks:                windows.WTD_REVOKE_NONE,
		UnionChoice:                     windows.WTD_CHOICE_FILE,
		StateAction:                     windows.WTD_STATEACTION_VERIFY,
		ProvFlags:                       windows.WTD_CACHE_ONLY_URL_RETRIEVAL | windows.WTD_REVOCATION_CHECK_NONE,
		FileOrCatalogOrBlobOrSgnrOrCert: unsafe.Pointer(fi),
	}

	verifyErr := windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, data)
	var signer string
	if verifyErr == nil {
		signer = extractSignerName(data.StateData)
	}
	closeWinTrustState(data)
	runtime.KeepAlive(fi)
	runtime.KeepAlive(pathPtr)

	if verifyErr == nil {
		return signer, boolPtr(true)
	}
	if errors.Is(verifyErr, windows.Errno(windows.TRUST_E_NOSIGNATURE)) {
		return verifyCatalogSignature(pathPtr)
	}
	return "", boolPtr(false)
}

func verifyCatalogSignature(pathPtr *uint16) (string, *bool) {
	if procCryptCATAdminEnumCatalogFromHash.Find() != nil ||
		procCryptCATCatalogInfoFromContext.Find() != nil ||
		procCryptCATAdminReleaseCatContext.Find() != nil ||
		procCryptCATAdminReleaseContext.Find() != nil {
		return "", nil
	}

	hFile, err := windows.CreateFile(
		pathPtr,
		windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		return "", nil
	}
	defer windows.CloseHandle(hFile)

	hCatAdmin, useV2, ok := acquireCatAdmin()
	if !ok {
		return "", nil
	}
	defer procCryptCATAdminReleaseContext.Call(uintptr(hCatAdmin), 0)

	hash, usedV2Hash := calcFileHash(hCatAdmin, hFile, useV2)
	if len(hash) == 0 {
		return "", nil
	}
	memberTagStr := strings.ToUpper(hex.EncodeToString(hash))
	memberTagPtr, err := windows.UTF16PtrFromString(memberTagStr)
	if err != nil {
		return "", nil
	}

	var prevCat windows.Handle
	defer func() {
		if prevCat != 0 {
			procCryptCATAdminReleaseCatContext.Call(uintptr(hCatAdmin), uintptr(prevCat), 0)
		}
	}()

	for {
		r, _, _ := procCryptCATAdminEnumCatalogFromHash.Call(
			uintptr(hCatAdmin),
			uintptr(unsafe.Pointer(&hash[0])),
			uintptr(len(hash)),
			0,
			uintptr(unsafe.Pointer(&prevCat)),
		)
		if r == 0 {
			// CryptCATAdminEnumCatalogFromHash releases the previous context when returning NULL.
			prevCat = 0
			break
		}
		catHandle := windows.Handle(r)
		prevCat = catHandle

		var ci catalogInfo
		ci.Size = uint32(unsafe.Sizeof(ci))
		okInfo, _, _ := procCryptCATCatalogInfoFromContext.Call(
			uintptr(catHandle),
			uintptr(unsafe.Pointer(&ci)),
			0,
		)
		if okInfo == 0 {
			continue
		}
		catPath := windows.UTF16ToString(ci.CatalogFile[:])
		if catPath == "" {
			continue
		}
		catPathPtr, err := windows.UTF16PtrFromString(catPath)
		if err != nil {
			continue
		}

		var catVer uint32
		if usedV2Hash {
			catVer = 2
		}
		wci := &winTrustCatalogInfo{
			Size:                 uint32(unsafe.Sizeof(winTrustCatalogInfo{})),
			CatalogVersion:       catVer,
			CatalogFilePath:      catPathPtr,
			MemberTag:            memberTagPtr,
			MemberFilePath:       pathPtr,
			MemberFile:           hFile,
			CalculatedFileHash:   &hash[0],
			CalculatedFileHashSz: uint32(len(hash)),
			CatAdmin:             hCatAdmin,
		}
		data := &windows.WinTrustData{
			Size:                            uint32(unsafe.Sizeof(windows.WinTrustData{})),
			UIChoice:                        windows.WTD_UI_NONE,
			RevocationChecks:                windows.WTD_REVOKE_NONE,
			UnionChoice:                     windows.WTD_CHOICE_CATALOG,
			StateAction:                     windows.WTD_STATEACTION_VERIFY,
			ProvFlags:                       windows.WTD_CACHE_ONLY_URL_RETRIEVAL | windows.WTD_REVOCATION_CHECK_NONE,
			FileOrCatalogOrBlobOrSgnrOrCert: unsafe.Pointer(wci),
		}

		verifyErr := windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, data)
		var signer string
		if verifyErr == nil {
			signer = extractSignerName(data.StateData)
		}
		closeWinTrustState(data)
		runtime.KeepAlive(wci)
		runtime.KeepAlive(catPathPtr)
		runtime.KeepAlive(memberTagPtr)
		runtime.KeepAlive(pathPtr)
		runtime.KeepAlive(hash)

		if verifyErr == nil {
			return signer, boolPtr(true)
		}
	}

	return "", boolPtr(false)
}

func acquireCatAdmin() (windows.Handle, bool, bool) {
	if procCryptCATAdminAcquireContext2.Find() == nil {
		if algPtr, err := windows.UTF16PtrFromString("SHA256"); err == nil {
			var h windows.Handle
			r, _, _ := procCryptCATAdminAcquireContext2.Call(
				uintptr(unsafe.Pointer(&h)),
				uintptr(unsafe.Pointer(&guidDriverActionVerify)),
				uintptr(unsafe.Pointer(algPtr)),
				0,
				0,
			)
			runtime.KeepAlive(algPtr)
			if r != 0 && h != 0 {
				return h, true, true
			}
		}
	}
	if procCryptCATAdminAcquireContext.Find() == nil {
		var h windows.Handle
		r, _, _ := procCryptCATAdminAcquireContext.Call(
			uintptr(unsafe.Pointer(&h)),
			uintptr(unsafe.Pointer(&guidDriverActionVerify)),
			0,
		)
		if r != 0 && h != 0 {
			return h, false, true
		}
	}
	return 0, false, false
}

func calcFileHash(hCatAdmin, hFile windows.Handle, useV2 bool) ([]byte, bool) {
	if useV2 && procCryptCATAdminCalcHashFromHandle2.Find() == nil {
		if hash := calcFileHashWith(hFile, func(size *uint32, buf *byte) uintptr {
			r, _, _ := procCryptCATAdminCalcHashFromHandle2.Call(
				uintptr(hCatAdmin),
				uintptr(hFile),
				uintptr(unsafe.Pointer(size)),
				uintptr(unsafe.Pointer(buf)),
				0,
			)
			return r
		}); len(hash) > 0 {
			return hash, true
		}
	}
	if procCryptCATAdminCalcHashFromHandle.Find() == nil {
		if hash := calcFileHashWith(hFile, func(size *uint32, buf *byte) uintptr {
			r, _, _ := procCryptCATAdminCalcHashFromHandle.Call(
				uintptr(hFile),
				uintptr(unsafe.Pointer(size)),
				uintptr(unsafe.Pointer(buf)),
				0,
			)
			return r
		}); len(hash) > 0 {
			return hash, false
		}
	}
	return nil, false
}

func calcFileHashWith(hFile windows.Handle, call func(size *uint32, buf *byte) uintptr) []byte {
	_, _ = windows.SetFilePointer(hFile, 0, nil, windows.FILE_BEGIN)
	var size uint32
	call(&size, nil)
	if size == 0 || size > 1024 {
		size = 32
	}
	buf := make([]byte, size)
	_, _ = windows.SetFilePointer(hFile, 0, nil, windows.FILE_BEGIN)
	r := call(&size, &buf[0])
	runtime.KeepAlive(buf)
	if r == 0 || size == 0 {
		return nil
	}
	if int(size) > len(buf) {
		size = uint32(len(buf))
	}
	return buf[:size]
}

func closeWinTrustState(data *windows.WinTrustData) {
	if data == nil {
		return
	}
	data.StateAction = windows.WTD_STATEACTION_CLOSE
	_ = windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, data)
}

func extractSignerName(stateData windows.Handle) string {
	if stateData == 0 {
		return ""
	}
	if procWTHelperProvDataFromStateData.Find() != nil ||
		procWTHelperGetProvSignerFromChain.Find() != nil ||
		procWTHelperGetProvCertFromChain.Find() != nil {
		return ""
	}
	provData, _, _ := procWTHelperProvDataFromStateData.Call(uintptr(stateData))
	if provData == 0 {
		return ""
	}
	signerPtr, _, _ := procWTHelperGetProvSignerFromChain.Call(provData, 0, 0, 0)
	if signerPtr == 0 {
		return ""
	}
	provCertPtr, _, _ := procWTHelperGetProvCertFromChain.Call(signerPtr, 0)
	if provCertPtr == 0 {
		return ""
	}
	// SAFETY: provCertPtr points into WinVerifyTrust state memory valid until WTD_STATEACTION_CLOSE.
	// Read via ReadProcessMemory to avoid converting a foreign uintptr directly into unsafe.Pointer.
	var provCert cryptProviderCert
	var read uintptr
	if err := windows.ReadProcessMemory(
		windows.CurrentProcess(),
		provCertPtr,
		(*byte)(unsafe.Pointer(&provCert)),
		unsafe.Sizeof(provCert),
		&read,
	); err != nil || read < unsafe.Sizeof(provCert) || provCert.Cert == nil {
		return ""
	}
	return certSimpleName(provCert.Cert)
}

func certSimpleName(cert *windows.CertContext) string {
	if cert == nil {
		return ""
	}
	n := windows.CertGetNameString(cert, windows.CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, nil, nil, 0)
	if n <= 1 {
		return ""
	}
	buf := make([]uint16, n)
	got := windows.CertGetNameString(cert, windows.CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, nil, &buf[0], n)
	if got <= 1 {
		return ""
	}
	if got > n {
		got = n
	}
	return windows.UTF16ToString(buf[:got])
}
