//go:build windows

package peer

import (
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

func startLoopbackServer(t *testing.T, network, addr string) (url string, infoCh <-chan Info, durCh <-chan time.Duration) {
	t.Helper()
	ln, err := net.Listen(network, addr)
	if err != nil {
		if network == "tcp" && strings.Contains(addr, "[::1]") {
			t.Skipf("IPv6 loopback unavailable: %v", err)
		}
		t.Fatalf("listen(%s, %s): %v", network, addr, err)
	}
	sport := uint16(ln.Addr().(*net.TCPAddr).Port)

	infos := make(chan Info, 1)
	durs := make(chan time.Duration, 1)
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
			start := time.Now()
			info := Lookup(sport, uint16(cp))
			elapsed := time.Since(start)
			select {
			case infos <- info:
			default:
			}
			select {
			case durs <- elapsed:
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
	return fmt.Sprintf("http://%s:%d/", host, sport), infos, durs
}

func waitLookupResult(t *testing.T, infoCh <-chan Info, durCh <-chan time.Duration) (Info, time.Duration) {
	t.Helper()
	var info Info
	var dur time.Duration
	select {
	case info = <-infoCh:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for peer Info")
	}
	select {
	case dur = <-durCh:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for lookup duration")
	}
	return info, dur
}

func formatBoolPtr(p *bool) string {
	if p == nil {
		return "<nil>"
	}
	return strconv.FormatBool(*p)
}

func TestLookupCurlIPv4(t *testing.T) {
	const curlPath = `C:\Windows\System32\curl.exe`
	if _, err := os.Stat(curlPath); err != nil {
		t.Skipf("curl.exe not found at %s: %v", curlPath, err)
	}
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	url, infoCh, durCh := startLoopbackServer(t, "tcp", "127.0.0.1:0")
	cmd := exec.Command(curlPath, "-s", url)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("curl failed: %v (out=%q)", err, string(out))
	}

	info, dur := waitLookupResult(t, infoCh, durCh)
	t.Logf("Lookup(curl IPv4) took %v: Known=%v PID=%d Exe=%q Signer=%q SignerValid=%s ParentExe=%q",
		dur, info.Known, info.PID, info.Exe, info.Signer, formatBoolPtr(info.SignerValid), info.ParentExe)

	if !info.Known {
		t.Fatalf("expected Known=true, got false (info=%+v)", info)
	}
	if info.PID == 0 {
		t.Fatalf("expected PID != 0")
	}
	if !strings.EqualFold(info.Exe, curlPath) {
		t.Fatalf("expected Exe=%q, got %q", curlPath, info.Exe)
	}
	if !strings.EqualFold(info.ParentExe, selfExe) {
		t.Fatalf("expected ParentExe=%q, got %q", selfExe, info.ParentExe)
	}
}

func TestLookupPowerShellCatalogSignature(t *testing.T) {
	const psPath = `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`
	if _, err := os.Stat(psPath); err != nil {
		t.Skipf("powershell.exe not found at %s: %v", psPath, err)
	}

	url, infoCh, durCh := startLoopbackServer(t, "tcp", "127.0.0.1:0")
	cmd := exec.Command(psPath, "-NoProfile", "-Command", "Invoke-WebRequest -UseBasicParsing "+url+" | Out-Null")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("powershell failed: %v (out=%q)", err, string(out))
	}

	info, dur := waitLookupResult(t, infoCh, durCh)
	t.Logf("Lookup(powershell catalog) took %v: Known=%v PID=%d Exe=%q Signer=%q SignerValid=%s ParentExe=%q",
		dur, info.Known, info.PID, info.Exe, info.Signer, formatBoolPtr(info.SignerValid), info.ParentExe)

	if !info.Known {
		t.Fatalf("expected Known=true, got false (info=%+v)", info)
	}
	if !strings.EqualFold(info.Exe, psPath) {
		t.Fatalf("expected Exe=%q, got %q", psPath, info.Exe)
	}
	if info.SignerValid == nil || !*info.SignerValid {
		t.Fatalf("expected SignerValid=true (catalog signature), got %s (Signer=%q)", formatBoolPtr(info.SignerValid), info.Signer)
	}
	if !strings.Contains(info.Signer, "Microsoft") {
		t.Fatalf("expected Signer to contain %q, got %q", "Microsoft", info.Signer)
	}
}

func TestLookupSelfUnsigned(t *testing.T) {
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	url, infoCh, durCh := startLoopbackServer(t, "tcp", "127.0.0.1:0")
	resp, err := http.Get(url)
	if err != nil {
		t.Fatalf("http.Get: %v", err)
	}
	_ = resp.Body.Close()

	info, dur := waitLookupResult(t, infoCh, durCh)
	t.Logf("Lookup(self unsigned) took %v: Known=%v PID=%d Exe=%q Signer=%q SignerValid=%s ParentExe=%q",
		dur, info.Known, info.PID, info.Exe, info.Signer, formatBoolPtr(info.SignerValid), info.ParentExe)

	if !info.Known {
		t.Fatalf("expected Known=true, got false (info=%+v)", info)
	}
	if !strings.EqualFold(info.Exe, selfExe) {
		t.Fatalf("expected Exe=%q, got %q", selfExe, info.Exe)
	}
	if info.PID != uint32(os.Getpid()) {
		t.Fatalf("expected PID=%d, got %d", os.Getpid(), info.PID)
	}
	if info.SignerValid == nil || *info.SignerValid {
		t.Fatalf("expected SignerValid=false (non-nil) for unsigned test binary, got %s (Signer=%q)", formatBoolPtr(info.SignerValid), info.Signer)
	}
}

func TestLookupCurlIPv6(t *testing.T) {
	const curlPath = `C:\Windows\System32\curl.exe`
	if _, err := os.Stat(curlPath); err != nil {
		t.Skipf("curl.exe not found at %s: %v", curlPath, err)
	}

	url, infoCh, durCh := startLoopbackServer(t, "tcp", "[::1]:0")
	cmd := exec.Command(curlPath, "-s", url)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("curl IPv6 failed: %v (out=%q)", err, string(out))
	}

	info, dur := waitLookupResult(t, infoCh, durCh)
	t.Logf("Lookup(curl IPv6) took %v: Known=%v PID=%d Exe=%q Signer=%q SignerValid=%s ParentExe=%q",
		dur, info.Known, info.PID, info.Exe, info.Signer, formatBoolPtr(info.SignerValid), info.ParentExe)

	if !info.Known {
		t.Fatalf("expected Known=true, got false (info=%+v)", info)
	}
	if !strings.EqualFold(info.Exe, curlPath) {
		t.Fatalf("expected Exe=%q, got %q", curlPath, info.Exe)
	}
}

func TestLookupNotFound(t *testing.T) {
	start := time.Now()
	info := Lookup(1, 1)
	elapsed := time.Since(start)
	t.Logf("Lookup(1, 1) took %v: Known=%v PID=%d Exe=%q Signer=%q SignerValid=%s ParentExe=%q",
		elapsed, info.Known, info.PID, info.Exe, info.Signer, formatBoolPtr(info.SignerValid), info.ParentExe)

	if info.Known {
		t.Fatalf("expected Known=false for (1, 1), got %+v", info)
	}
	if elapsed >= 200*time.Millisecond {
		t.Fatalf("expected Lookup(1, 1) < 200ms, got %v", elapsed)
	}
}
