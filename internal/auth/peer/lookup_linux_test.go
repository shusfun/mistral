//go:build linux

package peer

import (
	"encoding/binary"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

func startLoopbackServer(t *testing.T, network, addr string) (url string, infoCh <-chan Info, exeCh <-chan struct {
	pid uint32
	exe string
}) {
	t.Helper()
	ln, err := net.Listen(network, addr)
	if err != nil {
		if strings.Contains(addr, "[::1]") {
			t.Skipf("IPv6 loopback unavailable: %v", err)
		}
		t.Fatalf("listen(%s, %s): %v", network, addr, err)
	}
	sport := uint16(ln.Addr().(*net.TCPAddr).Port)

	infos := make(chan Info, 1)
	exes := make(chan struct {
		pid uint32
		exe string
	}, 1)
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, ps, err := net.SplitHostPort(r.RemoteAddr)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			cp, err := strconv.ParseUint(ps, 10, 16)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			info := Lookup(sport, uint16(cp))
			pid, exe := LookupExe(sport, uint16(cp))
			select {
			case infos <- info:
			default:
			}
			select {
			case exes <- struct {
				pid uint32
				exe string
			}{pid: pid, exe: exe}:
			default:
			}
			w.WriteHeader(http.StatusNoContent)
		}),
	}
	t.Cleanup(func() {
		_ = srv.Close()
		_ = ln.Close()
	})
	go func() {
		_ = srv.Serve(ln)
	}()

	host := "127.0.0.1"
	if strings.Contains(addr, "[::1]") {
		host = "[::1]"
	}
	return fmt.Sprintf("http://%s:%d/", host, sport), infos, exes
}

func formatNativeHex32(b0, b1, b2, b3 byte) string {
	v := binary.NativeEndian.Uint32([]byte{b0, b1, b2, b3})
	return fmt.Sprintf("%08X", v)
}

func formatNativeIPv6Hex(ip net.IP) string {
	ip16 := ip.To16()
	var sb strings.Builder
	for i := 0; i < 4; i++ {
		v := binary.NativeEndian.Uint32(ip16[i*4 : i*4+4])
		fmt.Fprintf(&sb, "%08X", v)
	}
	return sb.String()
}

func TestLookupSelfIPv4(t *testing.T) {
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	url, infoCh, exeCh := startLoopbackServer(t, "tcp4", "127.0.0.1:0")
	resp, err := http.Get(url)
	if err != nil {
		t.Fatalf("http.Get: %v", err)
	}
	_ = resp.Body.Close()

	var info Info
	select {
	case info = <-infoCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for peer Info")
	}
	gotExe := <-exeCh

	if !info.Known {
		t.Fatalf("expected Known=true, got false (info=%+v)", info)
	}
	if info.PID != uint32(os.Getpid()) {
		t.Fatalf("expected PID=%d, got %d", os.Getpid(), info.PID)
	}
	if info.Exe != selfExe {
		t.Fatalf("expected Exe=%q, got %q", selfExe, info.Exe)
	}
	if info.SignerValid != nil {
		t.Fatalf("expected SignerValid=nil on Linux, got %v", *info.SignerValid)
	}
	if gotExe.pid != info.PID || gotExe.exe != info.Exe {
		t.Fatalf("LookupExe=(%d, %q) != Lookup=(%d, %q)", gotExe.pid, gotExe.exe, info.PID, info.Exe)
	}
}

func TestLookupSelfIPv6(t *testing.T) {
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	url, infoCh, _ := startLoopbackServer(t, "tcp6", "[::1]:0")
	resp, err := http.Get(url)
	if err != nil {
		t.Fatalf("http.Get IPv6: %v", err)
	}
	_ = resp.Body.Close()

	select {
	case info := <-infoCh:
		if !info.Known || info.PID != uint32(os.Getpid()) || info.Exe != selfExe {
			t.Fatalf("unexpected IPv6 peer info: %+v (want pid=%d exe=%q)", info, os.Getpid(), selfExe)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for IPv6 peer Info")
	}
}

func TestLookupChildHelper(t *testing.T) {
	if target := os.Getenv("MISTRAL_PEER_TEST_URL"); target != "" {
		resp, err := http.Get(target)
		if err != nil {
			t.Fatalf("helper http.Get: %v", err)
		}
		_ = resp.Body.Close()
		return
	}

	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	url, infoCh, _ := startLoopbackServer(t, "tcp4", "127.0.0.1:0")
	cmd := exec.Command(selfExe, "-test.run=^TestLookupChildHelper$")
	cmd.Env = append(os.Environ(), "MISTRAL_PEER_TEST_URL="+url)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("child helper failed: %v (out=%q)", err, string(out))
	}

	select {
	case info := <-infoCh:
		if !info.Known {
			t.Fatalf("expected Known=true, got %+v", info)
		}
		if info.PID != uint32(cmd.Process.Pid) {
			t.Fatalf("expected child PID=%d, got %d", cmd.Process.Pid, info.PID)
		}
		if info.Exe != selfExe {
			t.Fatalf("expected Exe=%q, got %q", selfExe, info.Exe)
		}
		if info.ParentExe != selfExe {
			t.Fatalf("expected ParentExe=%q, got %q", selfExe, info.ParentExe)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for child peer Info")
	}
}

func TestLookupNotFound(t *testing.T) {
	start := time.Now()
	info := Lookup(1, 1)
	elapsed := time.Since(start)
	if info.Known {
		t.Fatalf("expected Known=false for (1, 1), got %+v", info)
	}
	if elapsed >= 200*time.Millisecond {
		t.Fatalf("expected Lookup(1, 1) < 200ms, got %v", elapsed)
	}
}

func TestParseProcNetTCPLine(t *testing.T) {
	lo4 := formatNativeHex32(127, 0, 0, 1)
	ext4 := formatNativeHex32(10, 0, 0, 5)
	lo6 := formatNativeIPv6Hex(net.ParseIP("::1"))
	mapped4 := formatNativeIPv6Hex(net.ParseIP("::ffff:127.0.0.1"))

	line := fmt.Sprintf("  0: %s:C000 %s:4D6C 01 00000000:00000000 00:00000000 00000000  1000 0 12345 1 0000 0", lo4, lo4)
	inode, estab, ok := parseProcNetTCPLine(line, false, 0x4D6C, 0xC000)
	if !ok || !estab || inode != "12345" {
		t.Fatalf("expected established match inode=12345, got inode=%q estab=%v ok=%v", inode, estab, ok)
	}
	if _, _, ok := parseProcNetTCPLine(line, false, 0xC000, 0x4D6C); ok {
		t.Fatal("expected reversed server/client ports to not match")
	}

	// LISTEN and TIME_WAIT must be ignored.
	for _, st := range []string{"0A", "06"} {
		l := fmt.Sprintf("  0: %s:C000 %s:4D6C %s 0:0 0:0 0 0 0 12345 1", lo4, lo4, st)
		if _, _, ok := parseProcNetTCPLine(l, false, 0x4D6C, 0xC000); ok {
			t.Fatalf("state %s must be skipped", st)
		}
	}

	// Non-loopback must be ignored.
	nonLo := fmt.Sprintf("  0: %s:C000 %s:4D6C 01 0:0 0:0 0 0 0 12345 1", ext4, lo4)
	if _, _, ok := parseProcNetTCPLine(nonLo, false, 0x4D6C, 0xC000); ok {
		t.Fatal("non-loopback line must be rejected")
	}

	// IPv6 ::1 and IPv4-mapped ::ffff:127.0.0.1 must match.
	line6 := fmt.Sprintf("  0: %s:C000 %s:4D6C 01 0:0 0:0 0 0 0 67890 1", lo6, lo6)
	if inode, estab, ok := parseProcNetTCPLine(line6, true, 0x4D6C, 0xC000); !ok || !estab || inode != "67890" {
		t.Fatalf("IPv6 ::1 match failed: inode=%q estab=%v ok=%v", inode, estab, ok)
	}
	lineMapped := fmt.Sprintf("  0: %s:C000 %s:4D6C 01 0:0 0:0 0 0 0 54321 1", mapped4, mapped4)
	if inode, estab, ok := parseProcNetTCPLine(lineMapped, true, 0x4D6C, 0xC000); !ok || !estab || inode != "54321" {
		t.Fatalf("IPv4-mapped IPv6 match failed: inode=%q estab=%v ok=%v", inode, estab, ok)
	}

	// Fallback non-established state (CLOSE_WAIT = 08) returns estab=false, ok=true.
	cw := fmt.Sprintf("  0: %s:C000 %s:4D6C 08 0:0 0:0 0 0 0 99999 1", lo4, lo4)
	if inode, estab, ok := parseProcNetTCPLine(cw, false, 0x4D6C, 0xC000); !ok || estab || inode != "99999" {
		t.Fatalf("CLOSE_WAIT fallback failed: inode=%q estab=%v ok=%v", inode, estab, ok)
	}
}

func TestParseProcStatPPID(t *testing.T) {
	if got := parseProcStatPPID("42 (my (weird) proc) S 17 42 42 0 -1"); got != 17 {
		t.Fatalf("expected ppid=17, got %d", got)
	}
	if got := parseProcStatPPID("invalid"); got != 0 {
		t.Fatalf("expected 0 for invalid stat, got %d", got)
	}
}
