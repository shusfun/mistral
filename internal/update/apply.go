package update

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/safefs"
)

type ApplyRequest struct {
	ParentPID        int      `json:"parent_pid"`
	Target           string   `json:"target"`
	Staged           string   `json:"staged"`
	Sidecars         []string `json:"sidecars,omitempty"`
	Executable       string   `json:"executable"`
	Args             []string `json:"args"`
	HealthURL        string   `json:"health_url"`
	Version          string   `json:"version"`
	PreviousInstance string   `json:"previous_instance"`
	StateFile        string   `json:"state_file"`
	Traceparent      string   `json:"traceparent,omitempty"`
}

var allowedSidecars = map[string]bool{
	"mistralctl.exe": true,
	"mistralctl":     true,
}

type sidecarState struct {
	path     string
	staged   string
	backup   string
	existed  bool
	replaced bool
}

// Apply executes from a copied helper outside the install tree.
// The caller has already authenticated and verified the signed release.
func Apply(r ApplyRequest) error {
	if err := validateRequest(r); err != nil {
		return err
	}
	if r.Traceparent == "" {
		var id [24]byte
		if _, err := rand.Read(id[:]); err != nil {
			return err
		}
		r.Traceparent = "00-" + hex.EncodeToString(id[:16]) + "-" + hex.EncodeToString(id[16:]) + "-01"
	}
	if r.ParentPID > 0 {
		if err := waitParent(r.ParentPID); err != nil {
			return err
		}
	}
	result := func(state string, e error) {
		detail := ""
		if e != nil {
			detail = e.Error()
		}
		b, _ := json.Marshal(map[string]any{"state": state, "error": detail, "version": r.Version, "traceparent": r.Traceparent, "trace_id": r.Traceparent[3:35]})
		_ = os.WriteFile(r.StateFile, b, 0600)
	}
	result("installing", nil)
	sidecarStates, sidecarErr := replaceSidecars(r.Sidecars)
	if sidecarErr != nil {
		if len(sidecarStates) > 0 {
			result("rolled_back", sidecarErr)
		} else {
			result("failed", sidecarErr)
		}
		return sidecarErr
	}
	failWithRollback := func(e error) error {
		if rbErr := restoreSidecars(sidecarStates); rbErr != nil {
			result("rollback_failed", rbErr)
			return rbErr
		}
		if len(sidecarStates) > 0 {
			result("rolled_back", e)
		} else {
			result("failed", e)
		}
		return e
	}
	backup := r.Target + ".previous"
	if _, e := os.Stat(backup); e == nil {
		if e = safefs.RemoveAll(backup); e != nil {
			return failWithRollback(e)
		}
	}
	var err error
	if strings.HasSuffix(strings.ToLower(r.Target), ".exe") {
		// Copy target to .previous first and atomically replace via MoveFileEx so target never disappears mid-update (M-S06).
		if b, e := os.ReadFile(r.Target); e == nil {
			if e = os.WriteFile(backup, b, 0700); e != nil {
				return failWithRollback(e)
			}
		} else {
			return failWithRollback(e)
		}
		for i := 0; i < 120; i++ {
			err = atomicReplaceTarget(r.Staged, r.Target)
			if err == nil {
				break
			}
			if errors.Is(err, os.ErrNotExist) {
				break
			}
			time.Sleep(250 * time.Millisecond)
		}
		if err != nil {
			return failWithRollback(err)
		}
	} else {
		for i := 0; i < 120; i++ {
			err = safefs.Rename(r.Target, backup)
			if err == nil {
				break
			}
			time.Sleep(250 * time.Millisecond)
		}
		if err != nil {
			return failWithRollback(err)
		}
	}
	rollback := func(cause error) error {
		sidecarRbErr := restoreSidecars(sidecarStates)
		_ = safefs.RemoveAll(r.Target)
		err := safefs.Rename(backup, r.Target)
		if err != nil {
			result("rollback_failed", err)
			return err
		}
		if sidecarRbErr != nil {
			result("rollback_failed", sidecarRbErr)
			return sidecarRbErr
		}
		cmd := exec.Command(r.Executable, r.Args...)
		hideWindow(cmd)
		_ = cmd.Start()
		result("rolled_back", cause)
		return cause
	}
	if !strings.HasSuffix(strings.ToLower(r.Target), ".exe") {
		if err = safefs.Rename(r.Staged, r.Target); err != nil {
			return rollback(err)
		}
	}
	cmd := exec.Command(r.Executable, r.Args...)
	hideWindow(cmd)
	if err = cmd.Start(); err != nil {
		return rollback(err)
	}
	client := http.Client{Timeout: time.Second}
	for i := 0; i < 60; i++ {
		req, e := http.NewRequest("GET", r.HealthURL, nil)
		if e != nil {
			return rollback(e)
		}
		req.Header.Set("traceparent", r.Traceparent)
		resp, e := client.Do(req)
		if e == nil {
			var h struct {
				Version  string `json:"version"`
				Instance string `json:"instance"`
				OK       bool   `json:"ok"`
				Service  string `json:"service"`
			}
			e = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&h)
			resp.Body.Close()
			if resp.StatusCode == 200 && e == nil && h.OK && h.Service == "mistral" && h.Version == r.Version && h.Instance != "" && h.Instance != r.PreviousInstance {
				pruneTargetArtifacts(r.Target)
				for _, s := range r.Sidecars {
					_ = safefs.RemoveAll(s + ".next")
				}
				result("complete", nil)
				return nil
			}
		}
		time.Sleep(time.Second)
	}
	_ = cmd.Process.Kill()
	_ = cmd.Wait()
	return rollback(errors.New("update_health_check_failed"))
}
func validateRequest(r ApplyRequest) error {
	if r.Traceparent != "" && !validApplyTrace(r.Traceparent) {
		return errors.New("invalid_update_trace")
	}
	u, e := url.Parse(r.HealthURL)
	if e != nil || u.Scheme != "http" || u.Path != "/healthz" || u.User != nil || u.RawQuery != "" || net.ParseIP(u.Hostname()) == nil || !net.ParseIP(u.Hostname()).IsLoopback() {
		return errors.New("invalid_health_url")
	}
	base := filepath.Base(r.Target)
	if !filepath.IsAbs(r.Target) || r.Staged != r.Target+".next" || (base != "mistral.exe" && base != "mistral.app") {
		return errors.New("invalid_update_target")
	}
	exe, err := filepath.Rel(r.Target, r.Executable)
	if base == "mistral.exe" && r.Executable != r.Target || base == "mistral.app" && (err != nil || strings.HasPrefix(exe, "..") || exe != "Contents"+string(filepath.Separator)+"MacOS"+string(filepath.Separator)+"mistral") {
		return errors.New("invalid_update_executable")
	}
	for _, path := range []string{r.Target, r.Staged} {
		if info, e := os.Lstat(path); e == nil && info.Mode()&os.ModeSymlink != 0 {
			return errors.New("update_link_rejected")
		}
	}
	if err := ValidateSidecars(r.Target, r.Sidecars); err != nil {
		return err
	}
	return nil
}

// ValidateSidecars ensures every sidecar sits directly beside target,
// uses an allowed basename, has no traversal segments or duplicates, and is not a symlink.
func ValidateSidecars(target string, sidecars []string) error {
	targetDir := filepath.Clean(filepath.Dir(target))
	seen := make(map[string]bool, len(sidecars))
	for _, s := range sidecars {
		if s == "" || !filepath.IsAbs(s) || hasPathTraversal(s) || filepath.Clean(s) != s {
			return errors.New("invalid_update_sidecar")
		}
		if filepath.Dir(s) != targetDir {
			return errors.New("invalid_update_sidecar")
		}
		if !allowedSidecars[filepath.Base(s)] {
			return errors.New("invalid_update_sidecar")
		}
		if seen[s] {
			return errors.New("invalid_update_sidecar")
		}
		seen[s] = true
		for _, p := range []string{s, s + ".next", s + ".previous"} {
			if info, e := os.Lstat(p); e == nil && info.Mode()&os.ModeSymlink != 0 {
				return errors.New("update_link_rejected")
			}
		}
	}
	return nil
}

func hasPathTraversal(p string) bool {
	for _, seg := range strings.FieldsFunc(p, func(r rune) bool { return r == '/' || r == '\\' }) {
		if seg == ".." || seg == "." {
			return true
		}
	}
	return false
}

func replaceSidecars(sidecars []string) ([]sidecarState, error) {
	states := make([]sidecarState, 0, len(sidecars))
	for _, s := range sidecars {
		st := sidecarState{
			path:   s,
			staged: s + ".next",
			backup: s + ".previous",
		}
		if info, err := os.Lstat(st.staged); err != nil {
			_ = restoreSidecars(states)
			return states, err
		} else if info.IsDir() {
			_ = restoreSidecars(states)
			return states, errors.New("invalid_update_sidecar")
		}
		if _, err := os.Stat(st.backup); err == nil {
			if err = safefs.RemoveAll(st.backup); err != nil {
				_ = restoreSidecars(states)
				return states, err
			}
		}
		if b, err := os.ReadFile(st.path); err == nil {
			if err = os.WriteFile(st.backup, b, 0700); err != nil {
				_ = restoreSidecars(states)
				return states, err
			}
			st.existed = true
		} else if !errors.Is(err, os.ErrNotExist) {
			_ = restoreSidecars(states)
			return states, err
		}
		var err error
		for i := 0; i < 120; i++ {
			err = atomicReplaceTarget(st.staged, st.path)
			if err == nil {
				break
			}
			if errors.Is(err, os.ErrNotExist) {
				break
			}
			time.Sleep(250 * time.Millisecond)
		}
		if err != nil {
			_ = restoreSidecars(states)
			return states, err
		}
		st.replaced = true
		states = append(states, st)
	}
	return states, nil
}

func restoreSidecars(states []sidecarState) error {
	var firstErr error
	for i := len(states) - 1; i >= 0; i-- {
		st := states[i]
		if !st.replaced {
			continue
		}
		if st.existed {
			if err := atomicReplaceTarget(st.backup, st.path); err != nil {
				_ = safefs.RemoveAll(st.path)
				if err2 := safefs.Rename(st.backup, st.path); err2 != nil && firstErr == nil {
					firstErr = err2
				}
			}
		} else {
			if err := safefs.RemoveAll(st.path); err != nil && firstErr == nil {
				firstErr = err
			}
		}
	}
	return firstErr
}

func validApplyTrace(trace string) bool {
	if len(trace) != 55 || trace[:3] != "00-" || trace[35] != '-' || trace[52] != '-' {
		return false
	}
	for _, part := range []string{trace[3:35], trace[36:52], trace[53:]} {
		if _, err := hex.DecodeString(part); err != nil || part != strings.ToLower(part) {
			return false
		}
	}
	return trace[3:35] != strings.Repeat("0", 32) && trace[36:52] != strings.Repeat("0", 16)
}

// RecoverInterruptedTarget restores <target>.previous if <target> went missing during an interrupted update (M-S06).
func RecoverInterruptedTarget(target string) error {
	if target == "" {
		return nil
	}
	if _, err := os.Stat(target); err == nil {
		return nil
	}
	backup := target + ".previous"
	if _, err := os.Stat(backup); err != nil {
		return nil
	}
	return safefs.Rename(backup, target)
}

// pruneTargetArtifacts removes stale .failed-* and temporary unpack trees while preserving the single latest .previous backup (M-S19).
func pruneTargetArtifacts(target string) {
	dir := filepath.Dir(target)
	base := filepath.Base(target)
	_ = safefs.RemoveAll(filepath.Join(dir, ".mistral-unpack"))
	_ = safefs.RemoveAll(target + ".next")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), base+".failed-") {
			_ = safefs.RemoveAll(filepath.Join(dir, entry.Name()))
		}
	}
}
