package app

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestCtlInstanceAddr(t *testing.T) {
	t.Run("missing instance.json wraps os.ErrNotExist", func(t *testing.T) {
		dir := t.TempDir()
		addr, err := CtlInstanceAddr(dir)
		if addr != "" {
			t.Fatalf("addr = %q, want empty", addr)
		}
		if !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("err = %v, want errors.Is(_, os.ErrNotExist)", err)
		}
	})

	t.Run("existing instance.json returns recorded addr", func(t *testing.T) {
		dir := t.TempDir()
		const wantAddr = "127.0.0.1:19820"
		if err := writeInstanceRecord(dir, wantAddr, "inst-test"); err != nil {
			t.Fatalf("writeInstanceRecord: %v", err)
		}
		got, err := CtlInstanceAddr(dir)
		if err != nil {
			t.Fatalf("CtlInstanceAddr: %v", err)
		}
		if got != wantAddr {
			t.Fatalf("addr = %q, want %q", got, wantAddr)
		}
	})
}

func TestCtlResolveDataDir(t *testing.T) {
	got, err := CtlResolveDataDir("")
	if err != nil {
		t.Fatalf("CtlResolveDataDir(\"\"): %v", err)
	}
	if filepath.Base(got) != "mistral" {
		t.Fatalf("CtlResolveDataDir(\"\") = %q, want path ending with mistral", got)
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
