package desktop

import (
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

var (
	rollbackReceiptMu        sync.Mutex
	rollbackReceiptDurations []time.Duration
)

func recordRollbackReceiptLatency(t *testing.T, elapsed time.Duration) {
	t.Helper()
	rollbackReceiptMu.Lock()
	rollbackReceiptDurations = append(rollbackReceiptDurations, elapsed)
	samples := append([]time.Duration(nil), rollbackReceiptDurations...)
	rollbackReceiptMu.Unlock()

	targetCount := 1
	if f := flag.Lookup("test.count"); f != nil {
		if parsed, err := strconv.Atoi(f.Value.String()); err == nil {
			targetCount = parsed
		}
	}
	if targetCount > 1 && len(samples) != targetCount {
		return
	}
	sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
	n := len(samples)
	p50 := samples[n/2]
	if n%2 == 0 {
		p50 = (samples[n/2-1] + samples[n/2]) / 2
	}
	t.Logf("rollback receipt latency summary (n=%d): p50=%s max=%s", n, p50, samples[n-1])
}

func linkOrCopyBinary(t *testing.T, src, dst string) error {
	t.Helper()
	if runtime.GOOS != "windows" {
		err := os.Link(src, dst)
		if err == nil {
			return nil
		}
		t.Logf("os.Link(%q, %q) failed (%v), falling back to copyTree", src, dst, err)
	}
	return copyTree(src, dst)
}

func TestGuardFixture(t *testing.T) {
	if os.Getenv("MISTRAL_GUARD_FIXTURE") != "1" {
		return
	}
	if trace := os.Getenv("MISTRAL_GUARD_TRACE"); trace != "" {
		f, err := os.OpenFile(trace, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		if err == nil {
			_, _ = fmt.Fprintf(f, "%s pid=%d args=%q receipt=%q\n", time.Now().Format(time.RFC3339Nano), os.Getpid(), os.Args, os.Getenv("MISTRAL_GUARD_RECEIPT"))
			_ = f.Close()
		}
	}
	if path := os.Getenv("MISTRAL_GUARD_RECEIPT"); path != "" {
		if err := os.WriteFile(path, []byte("restarted"), 0600); err != nil {
			fmt.Fprintf(os.Stderr, "guard fixture write receipt %q failed: %v\n", path, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	time.Sleep(30 * time.Second)
	os.Exit(0)
}

func TestGuardRestoresAfterUnhealthyProcessAndAcceptsHealthyIdentity(t *testing.T) {
	oldStart, oldHealth, oldPoll := guardStartupTimeout, guardHealthTimeout, guardPollInterval
	guardStartupTimeout = 2 * time.Second
	guardHealthTimeout = 80 * time.Millisecond
	guardPollInterval = 10 * time.Millisecond
	defer func() { guardStartupTimeout, guardHealthTimeout, guardPollInterval = oldStart, oldHealth, oldPoll }()
	for _, healthy := range []bool{true, false} {
		t.Run(map[bool]string{true: "healthy", false: "rollback"}[healthy], func(t *testing.T) {
			dir := t.TempDir()
			exe, e := os.Executable()
			if e != nil {
				t.Fatal(e)
			}
			target := filepath.Join(dir, "mistral")
			if runtime.GOOS == "windows" {
				target += ".exe"
			}
			if e = linkOrCopyBinary(t, exe, target); e != nil {
				t.Fatal(e)
			}
			txdir := filepath.Join(dir, "updates", "recovery", "fixture")
			if e = os.MkdirAll(txdir, 0700); e != nil {
				t.Fatal(e)
			}
			backup := filepath.Join(txdir, filepath.Base(target))
			if e = linkOrCopyBinary(t, target, backup); e != nil {
				t.Fatal(e)
			}
			var backupIno uint64
			if runtime.GOOS != "windows" {
				backupIno = fileInode(t, backup)
			}
			fixtureLogPath := filepath.Join(dir, "fixture.log")
			fixtureLog, e := os.OpenFile(fixtureLogPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
			if e != nil {
				t.Fatal(e)
			}
			cmd := exec.Command(target, "-test.run=TestGuardFixture")
			cmd.Env = append(os.Environ(), "MISTRAL_GUARD_FIXTURE=1")
			cmd.Stdout = fixtureLog
			cmd.Stderr = fixtureLog
			if e = cmd.Start(); e != nil {
				_ = fixtureLog.Close()
				t.Fatal(e)
			}
			_ = fixtureLog.Close()
			t.Cleanup(func() {
				assertNoGuardFixtureChildren(t, filepath.Base(dir))
			})
			t.Cleanup(func() {
				_ = cmd.Process.Kill()
				_ = cmd.Wait()
				reapAndVerifyFixturePID(t, cmd.Process.Pid)
			})
			listener, e := net.Listen("tcp", "127.0.0.1:0")
			if e != nil {
				t.Fatal(e)
			}
			srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if !healthy {
					w.WriteHeader(503)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "pid": cmd.Process.Pid, "service": "mistral", "instance": "new-instance", "version": "0.2.0", "update_transaction": "fixture"})
			})}
			go srv.Serve(listener)
			defer srv.Close()
			tx := transaction{ID: "fixture", Target: target, Backup: backup, Executable: target, Dir: dir, Addr: listener.Addr().String(), Args: []string{"-test.run=TestGuardFixture"}, Version: "0.2.0", Parent: 2147480000, PID: cmd.Process.Pid, State: "restarting"}
			path := filepath.Join(txdir, "transaction.json")
			if e = writeTransaction(path, tx); e != nil {
				t.Fatal(e)
			}
			receipt := filepath.Join(dir, "restarted")
			tracePath := filepath.Join(dir, "trace.log")
			relaunchLogPath := filepath.Join(dir, "relaunch.log")
			var relaunchLog *os.File
			var relaunchedPID int
			var relaunchedAt time.Time
			if !healthy {
				var openErr error
				relaunchLog, openErr = os.OpenFile(relaunchLogPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
				if openErr != nil {
					t.Fatal(openErr)
				}
				oldHook := configureGuardRelaunch
				oldOnRelaunched := onGuardRelaunched
				configureGuardRelaunch = func(c *exec.Cmd) {
					c.Stdout = relaunchLog
					c.Stderr = relaunchLog
				}
				onGuardRelaunched = func(pid int) {
					relaunchedPID = pid
					relaunchedAt = time.Now()
				}
				t.Cleanup(func() {
					configureGuardRelaunch = oldHook
					onGuardRelaunched = oldOnRelaunched
					_ = relaunchLog.Close()
					reapAndVerifyFixturePID(t, relaunchedPID)
				})
			}
			t.Setenv("MISTRAL_GUARD_FIXTURE", "1")
			t.Setenv("MISTRAL_GUARD_RECEIPT", receipt)
			t.Setenv("MISTRAL_GUARD_TRACE", tracePath)
			guardStart := time.Now()
			if e = RunGuard(path); e != nil {
				t.Fatal(e)
			}
			guardDone := time.Now()
			if relaunchLog != nil {
				_ = relaunchLog.Close()
			}
			b, e := os.ReadFile(filepath.Join(dir, "update-status.json"))
			if e != nil {
				t.Fatal(e)
			}
			var result map[string]any
			_ = json.Unmarshal(b, &result)
			want := "rolled_back"
			if healthy {
				want = "complete"
			}
			if result["state"] != want {
				t.Fatal(string(b))
			}
			if !healthy {
				if relaunchedPID <= 0 {
					t.Fatalf("expected relaunched pid to be recorded (status=%s)", string(b))
				}
				if gotPID, ok := result["pid"].(float64); !ok || int(gotPID) != relaunchedPID {
					t.Fatalf("update-status.json pid = %v, want %d (status=%s)", result["pid"], relaunchedPID, string(b))
				}
				if runtime.GOOS != "windows" {
					if gotIno := fileInode(t, target); gotIno != backupIno {
						t.Fatalf("rollback target inode = %d, want backup inode %d", gotIno, backupIno)
					}
				}
				until := time.Now().Add(3 * time.Second)
				for time.Now().Before(until) {
					if _, e = os.Stat(receipt); e == nil {
						startAt := relaunchedAt
						if startAt.IsZero() {
							startAt = guardStart
						}
						recordRollbackReceiptLatency(t, time.Since(startAt))
						return
					}
					time.Sleep(10 * time.Millisecond)
				}
				// Diagnostic-only post-timeout observation (test already failed at 3s).
				psOut, _ := exec.Command("/bin/ps", "-axo", "pid,ppid,stat,etime,pcpu,command").Output()
				var matchedPS []string
				for _, line := range strings.Split(string(psOut), "\n") {
					if strings.Contains(line, "TestGuardFixture") || strings.Contains(line, filepath.Base(dir)) {
						matchedPS = append(matchedPS, line)
					}
				}
				lateAt := "never(within +10s)"
				lateUntil := time.Now().Add(10 * time.Second)
				for time.Now().Before(lateUntil) {
					if _, statErr := os.Stat(receipt); statErr == nil {
						lateAt = time.Since(guardDone).String()
						break
					}
					time.Sleep(50 * time.Millisecond)
				}
				relaunchOut, _ := os.ReadFile(relaunchLogPath)
				fixtureOut, _ := os.ReadFile(fixtureLogPath)
				traceOut, _ := os.ReadFile(tracePath)
				targetInfo, targetErr := os.Stat(target)
				exeInfo, _ := os.Stat(exe)
				targetSize := int64(-1)
				if targetInfo != nil {
					targetSize = targetInfo.Size()
				}
				exeSize := int64(-1)
				if exeInfo != nil {
					exeSize = exeInfo.Size()
				}
				t.Fatalf("previous executable was not relaunched within 3s (runGuard=%s, lateReceiptAfterGuard=%s, relaunchedPID=%d, receipt=%s, targetSize=%d, exeSize=%d, targetStatErr=%v, status=%s)\ntrace.log:\n%s\nmatched ps:\n%s\nrelaunch output:\n%s\nfixture output:\n%s",
					guardDone.Sub(guardStart), lateAt, relaunchedPID, receipt, targetSize, exeSize, targetErr, string(b), string(traceOut), strings.Join(matchedPS, "\n"), string(relaunchOut), string(fixtureOut))
			}
		})
	}
}

func TestTransactionRejectsPathsOutsideRecoveryDirectory(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "transaction.json")
	b, _ := json.Marshal(transaction{ID: "x", Dir: dir, Target: filepath.Join(dir, "app"), Backup: filepath.Join(dir, "backup")})
	_ = os.WriteFile(p, b, 0600)
	if _, e := readTransaction(p); e == nil {
		t.Fatal("invalid recovery path accepted")
	}
}
