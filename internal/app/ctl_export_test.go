package app

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestCtlServiceAddr(t *testing.T) {
	t.Run("defaults to DefaultListenAddr", func(t *testing.T) {
		t.Setenv("BERTH_SVC_INFER_URL", "")
		if got := CtlServiceAddr(); got != DefaultListenAddr {
			t.Fatalf("CtlServiceAddr() = %q, want %q", got, DefaultListenAddr)
		}
	})

	t.Run("reads host:port from BERTH_SVC_INFER_URL", func(t *testing.T) {
		t.Setenv("BERTH_SVC_INFER_URL", "http://127.0.0.1:24567")
		if got := CtlServiceAddr(); got != "127.0.0.1:24567" {
			t.Fatalf("CtlServiceAddr() = %q, want 127.0.0.1:24567", got)
		}
	})
}

func TestCtlResolveDataDir(t *testing.T) {
	got, err := CtlResolveDataDir("")
	if err != nil {
		t.Fatalf("CtlResolveDataDir(\"\"): %v", err)
	}
	if !strings.HasSuffix(filepath.ToSlash(got), "/Berth/plugin-work/mistral/data") {
		t.Fatalf("CtlResolveDataDir(\"\") = %q, want path ending with /Berth/plugin-work/mistral/data", got)
	}

	custom := t.TempDir()
	gotCustom, err := CtlResolveDataDir(custom)
	if err != nil {
		t.Fatalf("CtlResolveDataDir(custom): %v", err)
	}
	wantCustom, err := filepath.Abs(custom)
	if err != nil {
		t.Fatalf("filepath.Abs: %v", err)
	}
	if gotCustom != wantCustom {
		t.Fatalf("CtlResolveDataDir(custom) = %q, want %q", gotCustom, wantCustom)
	}
}
