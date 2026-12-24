package desktop

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestRestoreTargetReusesBackupInodeOnSameVolume(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("same-volume rename of running backup is POSIX-only")
	}
	dir := t.TempDir()
	backup := filepath.Join(dir, "updates", "recovery", "tx1", "mistral")
	target := filepath.Join(dir, "mistral")
	if err := os.MkdirAll(filepath.Dir(backup), 0700); err != nil {
		t.Fatal(err)
	}
	want := []byte("backup-binary-content")
	if err := os.WriteFile(backup, want, 0755); err != nil {
		t.Fatal(err)
	}
	wantIno := fileInode(t, backup)
	if err := restoreTarget(backup, target, "tx1"); err != nil {
		t.Fatalf("restoreTarget failed: %v", err)
	}
	gotIno := fileInode(t, target)
	if gotIno != wantIno {
		t.Fatalf("target inode = %d, want backup inode %d", gotIno, wantIno)
	}
	if _, err := os.Stat(backup); !os.IsNotExist(err) {
		t.Fatalf("expected backup to be moved atomically, stat err = %v", err)
	}
	got, err := os.ReadFile(target)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("restored content mismatch: err=%v len=%d", err, len(got))
	}
}

func TestRestoreTargetViaStagingAtomicAndClean(t *testing.T) {
	dir := t.TempDir()
	backup := filepath.Join(dir, "backup", "mistral")
	target := filepath.Join(dir, "mistral")
	if err := os.MkdirAll(filepath.Dir(backup), 0700); err != nil {
		t.Fatal(err)
	}
	want := []byte("staged-binary-content")
	if err := os.WriteFile(backup, want, 0755); err != nil {
		t.Fatal(err)
	}
	if err := restoreTargetViaStaging(backup, target, "tx2"); err != nil {
		t.Fatalf("restoreTargetViaStaging failed: %v", err)
	}
	got, err := os.ReadFile(target)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("staged content mismatch: err=%v len=%d", err, len(got))
	}
	if _, err := os.Stat(backup); err != nil {
		t.Fatalf("expected backup preserved in staging mode: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), ".restore-") {
			t.Fatalf("stale staging entry left behind: %s", e.Name())
		}
	}
}
