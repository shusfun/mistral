package app

import (
	"context"
	"net"
	"net/http"
	"sync"

	"github.com/shusfun/mistral/internal/auth/peer"
)

type peerConnContextKey struct{}

type peerConn struct {
	serverPort uint16
	clientPort uint16

	exeOnce sync.Once
	exePID  uint32
	exePath string

	infoOnce sync.Once
	info     peer.Info
}

func withPeerConnContext(ctx context.Context, conn net.Conn) context.Context {
	if conn == nil {
		return ctx
	}
	serverPort := loopbackAddrPort(conn.LocalAddr())
	clientPort := loopbackAddrPort(conn.RemoteAddr())
	if serverPort == 0 || clientPort == 0 {
		return ctx
	}
	return context.WithValue(ctx, peerConnContextKey{}, &peerConn{
		serverPort: serverPort,
		clientPort: clientPort,
	})
}

func loopbackAddrPort(addr net.Addr) uint16 {
	ta, ok := addr.(*net.TCPAddr)
	if !ok || ta == nil || ta.IP == nil || !ta.IP.IsLoopback() || ta.Port <= 0 || ta.Port > 65535 {
		return 0
	}
	return uint16(ta.Port)
}

func peerConnFromRequest(r *http.Request) *peerConn {
	if r == nil || isDesktopInProcessRequest(r) {
		return nil
	}
	pc, _ := r.Context().Value(peerConnContextKey{}).(*peerConn)
	return pc
}

func peerExe(r *http.Request) string {
	pc := peerConnFromRequest(r)
	if pc == nil {
		return ""
	}
	pc.exeOnce.Do(func() {
		pc.exePID, pc.exePath = peer.LookupExe(pc.serverPort, pc.clientPort)
	})
	return pc.exePath
}

func peerInfo(r *http.Request) peer.Info {
	pc := peerConnFromRequest(r)
	if pc == nil {
		return peer.Info{}
	}
	pc.infoOnce.Do(func() {
		pc.info = peer.Lookup(pc.serverPort, pc.clientPort)
	})
	return pc.info
}
