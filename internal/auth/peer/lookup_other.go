//go:build !windows

package peer

// Info describes the local loopback peer process identified for a TCP connection.
type Info struct {
	Known       bool // false = 查不到/非 Windows
	PID         uint32
	Exe         string // 完整路径
	Signer      string // 签名证书主题 CN；无签名为 ""
	SignerValid *bool  // nil = 未知；无签名 → false
	ParentExe   string
}

// Lookup looks up the local loopback peer process on non-Windows platforms.
func Lookup(serverPort, clientPort uint16) Info {
	return lookupPeer(serverPort, clientPort)
}

// LookupExe returns the peer PID and executable path on non-Windows platforms.
func LookupExe(serverPort, clientPort uint16) (uint32, string) {
	return lookupPeerExe(serverPort, clientPort)
}
