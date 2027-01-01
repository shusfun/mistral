package main

import (
	"testing"
)

func TestParseCLIRequiresDataDir(t *testing.T) {
	if _, err := parseCLI(nil, nil, nil); err == nil {
		t.Fatal("expected error when --data-dir is missing")
	}
	if _, err := parseCLI([]string{"--data-dir", "   "}, nil, nil); err == nil {
		t.Fatal("expected error when --data-dir is blank")
	}

	cfg, err := parseCLI([]string{"--data-dir", "/tmp/mistral-plugin", "--extension-dir", "/tmp/ext"}, nil, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.addr != defaultListenAddr {
		t.Fatalf("addr = %q, want %q", cfg.addr, defaultListenAddr)
	}
	if cfg.dataDir != "/tmp/mistral-plugin" || cfg.extensionDir != "/tmp/ext" {
		t.Fatalf("unexpected config: %+v", cfg)
	}
}

func TestParseCLIMistralPortAndLoopback(t *testing.T) {
	envPort := func(val string) func(string) string {
		return func(k string) string {
			if k == "MISTRAL_PORT" {
				return val
			}
			return ""
		}
	}

	t.Run("reads MISTRAL_PORT", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--data-dir", "/tmp/d"}, envPort("41005"), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.addr != "127.0.0.1:41005" {
			t.Fatalf("addr = %q, want 127.0.0.1:41005", cfg.addr)
		}
	})

	t.Run("allows port 0 from MISTRAL_PORT", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--data-dir", "/tmp/d"}, envPort("0"), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.addr != "127.0.0.1:0" {
			t.Fatalf("addr = %q, want 127.0.0.1:0", cfg.addr)
		}
	})

	t.Run("blank MISTRAL_PORT falls back to default", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--data-dir", "/tmp/d"}, envPort("   "), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.addr != defaultListenAddr {
			t.Fatalf("addr = %q, want %q", cfg.addr, defaultListenAddr)
		}
	})

	t.Run("explicit addr overrides MISTRAL_PORT", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--data-dir", "/tmp/d", "--addr", "127.0.0.1:22222"}, envPort("21000"), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.addr != "127.0.0.1:22222" {
			t.Fatalf("addr = %q, want 127.0.0.1:22222", cfg.addr)
		}
	})

	t.Run("explicit addr overrides invalid MISTRAL_PORT", func(t *testing.T) {
		if _, err := parseCLI([]string{"--data-dir", "/tmp/d", "--addr", "::1:22222"}, envPort("not-a-port"), nil); err == nil {
			t.Fatal("expected unbracketed IPv6 error")
		}
		cfg, err := parseCLI([]string{"--data-dir", "/tmp/d", "--addr", "[::1]:22222"}, envPort("not-a-port"), nil)
		if err != nil {
			t.Fatalf("unexpected error for IPv6 loopback: %v", err)
		}
		if cfg.addr != "[::1]:22222" {
			t.Fatalf("addr = %q, want [::1]:22222", cfg.addr)
		}
	})

	for _, bad := range []string{"abc", "-1", "65536", "0.0.0.0:19820", "19820x"} {
		t.Run("rejects invalid MISTRAL_PORT "+bad, func(t *testing.T) {
			if _, err := parseCLI([]string{"--data-dir", "/tmp/d"}, envPort(bad), nil); err == nil {
				t.Fatalf("expected error for MISTRAL_PORT=%q", bad)
			}
		})
	}

	for _, bad := range []string{"", "0.0.0.0:19820", "localhost:19820", "example.com:19820", "127.0.0.1:99999"} {
		t.Run("rejects non-loopback or invalid addr "+bad, func(t *testing.T) {
			if _, err := parseCLI([]string{"--data-dir", "/tmp/d", "--addr", bad}, nil, nil); err == nil {
				t.Fatalf("expected error for --addr=%q", bad)
			}
		})
	}
}
