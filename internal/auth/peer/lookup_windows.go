//go:build windows

package peer

import (
	"encoding/binary"
	"errors"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Info describes the local loopback peer process identified for a TCP connection.
type Info struct {
	Known       bool // false = 查不到/非 Windows
	PID         uint32
	Exe         string // 完整路径
	Signer      string // 签名证书主题 CN；无签名为 ""
	SignerValid *bool  // nil = 未知；无签名 → false
	ParentExe   string
}

const (
	tcpTableOwnerPIDAll = 5
	tcpStateListen      = 2
	tcpStateEstab       = 5
	tcpStateTimeWait    = 11

	ipv4RowSize = 24
	ipv6RowSize = 56

	maxTCPTableSize    = 64 << 20 // 64 MiB defensive upper bound
	maxTCPTableRetries = 3

	maxExePathChars = 32768
)

var (
	modIPHlpAPI             = windows.NewLazySystemDLL("iphlpapi.dll")
	procGetExtendedTcpTable = modIPHlpAPI.NewProc("GetExtendedTcpTable")

	modWinTrust                          = windows.NewLazySystemDLL("wintrust.dll")
	procCryptCATAdminAcquireContext2     = modWinTrust.NewProc("CryptCATAdminAcquireContext2")
	procCryptCATAdminAcquireContext      = modWinTrust.NewProc("CryptCATAdminAcquireContext")
	procCryptCATAdminReleaseContext      = modWinTrust.NewProc("CryptCATAdminReleaseContext")
	procCryptCATAdminCalcHashFromHandle2 = modWinTrust.NewProc("CryptCATAdminCalcHashFromFileHandle2")
	procCryptCATAdminCalcHashFromHandle  = modWinTrust.NewProc("CryptCATAdminCalcHashFromFileHandle")
	procCryptCATAdminEnumCatalogFromHash = modWinTrust.NewProc("CryptCATAdminEnumCatalogFromHash")
	procCryptCATCatalogInfoFromContext   = modWinTrust.NewProc("CryptCATCatalogInfoFromContext")
	procCryptCATAdminReleaseCatContext   = modWinTrust.NewProc("CryptCATAdminReleaseCatalogContext")
	procWTHelperProvDataFromStateData    = modWinTrust.NewProc("WTHelperProvDataFromStateData")
	procWTHelperGetProvSignerFromChain   = modWinTrust.NewProc("WTHelperGetProvSignerFromChain")
	procWTHelperGetProvCertFromChain     = modWinTrust.NewProc("WTHelperGetProvCertFromChain")

	// DRIVER_ACTION_VERIFY {F750E6C3-38EE-11D1-85E5-00C04FC295EE}
	guidDriverActionVerify = windows.GUID{
		Data1: 0xF750E6C3,
		Data2: 0x38EE,
		Data3: 0x11D1,
		Data4: [8]byte{0x85, 0xE5, 0x00, 0xC0, 0x4F, 0xC2, 0x95, 0xEE},
	}
)

// winTrustCatalogInfo matches WINTRUST_CATALOG_INFO in wintrust.h (72 bytes on 64-bit).
type winTrustCatalogInfo struct {
	Size                 uint32
	CatalogVersion       uint32
	CatalogFilePath      *uint16
	MemberTag            *uint16
	MemberFilePath       *uint16
	MemberFile           windows.Handle
	CalculatedFileHash   *byte
	CalculatedFileHashSz uint32
	CatalogContext       uintptr
	CatAdmin             windows.Handle
}

// catalogInfo matches CATALOG_INFO in mscat.h (524 bytes).
type catalogInfo struct {
	Size        uint32
	CatalogFile [windows.MAX_PATH]uint16
}

// cryptProviderCert matches the leading fields of CRYPT_PROVIDER_CERT in wintrust.h.
type cryptProviderCert struct {
	Size uint32
	Cert *windows.CertContext
}

// Lookup 查找「从 clientPort 连到本机 serverPort」的回环连接的对端进程。
// 支持 IPv4 与 IPv6 回环；任一步失败都返回已拿到的部分字段，Known 只在拿到 Exe 时为 true。永不 panic。
func Lookup(serverPort, clientPort uint16) (info Info) {
	defer func() {
		_ = recover()
	}()

	if serverPort == 0 || clientPort == 0 {
		return Info{}
	}

	pid, ok := lookupPID(serverPort, clientPort)
	if !ok || pid == 0 {
		return Info{}
	}
	info.PID = pid

	exe := exePath(pid)
	if exe == "" {
		return info
	}
	info.Exe = exe
	info.Known = true

	info.Signer, info.SignerValid = verifySignature(exe)
	info.ParentExe = parentExe(pid)
	return info
}

func lookupPID(serverPort, clientPort uint16) (uint32, bool) {
	if pid, ok := lookupPIDv4(serverPort, clientPort); ok {
		return pid, true
	}
	return lookupPIDv6(serverPort, clientPort)
}

func lookupPIDv4(serverPort, clientPort uint16) (uint32, bool) {
	var fallback uint32
	pid, ok := lookupTCPTable(windows.AF_INET, ipv4RowSize, func(row []byte) (uint32, bool) {
		if row[4] != 127 || row[12] != 127 {
			return 0, false
		}
		lport := uint16(row[8])<<8 | uint16(row[9])
		rport := uint16(row[16])<<8 | uint16(row[17])
		if lport != clientPort || rport != serverPort {
			return 0, false
		}
		state := binary.LittleEndian.Uint32(row[0:4])
		if state == tcpStateListen || state == tcpStateTimeWait {
			return 0, false
		}
		p := binary.LittleEndian.Uint32(row[20:24])
		if p == 0 {
			return 0, false
		}
		if state == tcpStateEstab {
			return p, true
		}
		if fallback == 0 {
			fallback = p
		}
		return 0, false
	})
	if ok {
		return pid, true
	}
	if fallback != 0 {
		return fallback, true
	}
	return 0, false
}

func lookupPIDv6(serverPort, clientPort uint16) (uint32, bool) {
	var fallback uint32
	pid, ok := lookupTCPTable(windows.AF_INET6, ipv6RowSize, func(row []byte) (uint32, bool) {
		if !isIPv6Loopback(row[0:16]) || !isIPv6Loopback(row[24:40]) {
			return 0, false
		}
		lport := uint16(row[20])<<8 | uint16(row[21])
		rport := uint16(row[44])<<8 | uint16(row[45])
		if lport != clientPort || rport != serverPort {
			return 0, false
		}
		state := binary.LittleEndian.Uint32(row[48:52])
		if state == tcpStateListen || state == tcpStateTimeWait {
			return 0, false
		}
		p := binary.LittleEndian.Uint32(row[52:56])
		if p == 0 {
			return 0, false
		}
		if state == tcpStateEstab {
			return p, true
		}
		if fallback == 0 {
			fallback = p
		}
		return 0, false
	})
	if ok {
		return pid, true
	}
	if fallback != 0 {
		return fallback, true
	}
	return 0, false
}

func isIPv6Loopback(addr []byte) bool {
	if len(addr) != 16 {
		return false
	}
	// ::1
	allZero := true
	for i := 0; i < 15; i++ {
		if addr[i] != 0 {
			allZero = false
			break
		}
	}
	if allZero && addr[15] == 1 {
		return true
	}
	// ::ffff:127.0.0.0/8
	for i := 0; i < 10; i++ {
		if addr[i] != 0 {
			return false
		}
	}
	return addr[10] == 0xff && addr[11] == 0xff && addr[12] == 127
}

func lookupTCPTable(family uint32, rowSize int, match func(row []byte) (uint32, bool)) (uint32, bool) {
	if procGetExtendedTcpTable.Find() != nil || rowSize <= 0 {
		return 0, false
	}
	var size uint32
	for attempt := 0; attempt < maxTCPTableRetries; attempt++ {
		if size == 0 {
			r, _, _ := procGetExtendedTcpTable.Call(
				0,
				uintptr(unsafe.Pointer(&size)),
				0,
				uintptr(family),
				tcpTableOwnerPIDAll,
				0,
			)
			if r != uintptr(windows.ERROR_INSUFFICIENT_BUFFER) && r != 0 {
				return 0, false
			}
			if size < 4 || size > maxTCPTableSize {
				return 0, false
			}
		}

		buf := make([]byte, size)
		r, _, _ := procGetExtendedTcpTable.Call(
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(unsafe.Pointer(&size)),
			0,
			uintptr(family),
			tcpTableOwnerPIDAll,
			0,
		)
		runtime.KeepAlive(buf)
		if r == uintptr(windows.ERROR_INSUFFICIENT_BUFFER) {
			if size < 4 || size > maxTCPTableSize {
				return 0, false
			}
			continue
		}
		if r != 0 || len(buf) < 4 {
			return 0, false
		}

		n := binary.LittleEndian.Uint32(buf[0:4])
		maxRows := uint32((len(buf) - 4) / rowSize)
		if n > maxRows {
			n = maxRows
		}
		for i := uint32(0); i < n; i++ {
			start := 4 + int(i)*rowSize
			end := start + rowSize
			if pid, ok := match(buf[start:end]); ok {
				return pid, true
			}
		}
		return 0, false
	}
	return 0, false
}

func exePath(pid uint32) string {
	if pid == 0 {
		return ""
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h)

	bufLen := 1024
	for {
		buf := make([]uint16, bufLen)
		n := uint32(len(buf))
		err := windows.QueryFullProcessImageName(h, 0, &buf[0], &n)
		if err == nil {
			if n > uint32(len(buf)) {
				n = uint32(len(buf))
			}
			return windows.UTF16ToString(buf[:n])
		}
		if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || bufLen >= maxExePathChars {
			return ""
		}
		bufLen *= 2
		if bufLen > maxExePathChars {
			bufLen = maxExePathChars
		}
	}
}

func parentExe(pid uint32) string {
	if pid == 0 {
		return ""
	}
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil || snap == windows.InvalidHandle {
		return ""
	}
	defer windows.CloseHandle(snap)

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snap, &entry); err != nil {
		return ""
	}
	for {
		if entry.ProcessID == pid {
			ppid := entry.ParentProcessID
			if ppid == 0 || ppid == pid {
				return ""
			}
			return exePath(ppid)
		}
		if err := windows.Process32Next(snap, &entry); err != nil {
			return ""
		}
	}
}

// LookupExe 只查 PID 与程序路径（不验签、不查父进程），供每个连接记录 last_used_exe 用。
func LookupExe(serverPort, clientPort uint16) (pid uint32, exe string) {
	defer func() {
		_ = recover()
	}()
	if serverPort == 0 || clientPort == 0 {
		return 0, ""
	}
	pid, ok := lookupPID(serverPort, clientPort)
	if !ok || pid == 0 {
		return 0, ""
	}
	return pid, exePath(pid)
}
