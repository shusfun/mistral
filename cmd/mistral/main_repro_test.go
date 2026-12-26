package main

import (
	"bytes"
	"errors"
	"flag"
	"testing"
)

func TestReproHelpReturnsErrHelp(t *testing.T) {
	for _, arg := range []string{"-h", "--help"} {
		t.Run(arg, func(t *testing.T) {
			var buf bytes.Buffer
			_, err := parseCLI([]string{arg}, nil, &buf)
			if !errors.Is(err, flag.ErrHelp) {
				t.Fatalf("parseCLI([%q]) err = %v, want flag.ErrHelp", arg, err)
			}
		})
	}
}

func TestReproStandaloneIgnoresMistralPort(t *testing.T) {
	envPort := func(val string) func(string) string {
		return func(k string) string {
			if k == "MISTRAL_PORT" {
				return val
			}
			return ""
		}
	}

	t.Run("no-open ignores MISTRAL_PORT", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--no-open"}, envPort("41005"), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.addr != defaultListenAddr {
			t.Fatalf("standalone addr = %q, want %q (must ignore MISTRAL_PORT)", cfg.addr, defaultListenAddr)
		}
	})

	t.Run("quit ignores invalid MISTRAL_PORT", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--quit"}, envPort("not-a-port"), nil)
		if err != nil {
			t.Fatalf("standalone --quit failed due to MISTRAL_PORT: %v", err)
		}
		if cfg.addr != defaultListenAddr || !cfg.quit {
			t.Fatalf("unexpected config: %+v", cfg)
		}
	})

	t.Run("default ignores invalid MISTRAL_PORT", func(t *testing.T) {
		cfg, err := parseCLI(nil, envPort("abc"), nil)
		if err != nil {
			t.Fatalf("standalone launch failed due to MISTRAL_PORT: %v", err)
		}
		if cfg.addr != defaultListenAddr {
			t.Fatalf("standalone addr = %q, want %q", cfg.addr, defaultListenAddr)
		}
	})

	t.Run("plugin-mode still reads MISTRAL_PORT", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--plugin-mode", "--data-dir", "/tmp/d"}, envPort("41005"), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.addr != "127.0.0.1:41005" {
			t.Fatalf("plugin addr = %q, want 127.0.0.1:41005", cfg.addr)
		}
	})

	t.Run("plugin-mode rejects invalid MISTRAL_PORT", func(t *testing.T) {
		if _, err := parseCLI([]string{"--plugin-mode", "--data-dir", "/tmp/d"}, envPort("abc"), nil); err == nil {
			t.Fatal("expected error for invalid MISTRAL_PORT in plugin mode")
		}
	})
}

func TestReproIsPluginModeArgLastWins(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want bool
	}{
		{"false then true", []string{"--plugin-mode=false", "--plugin-mode=true"}, true},
		{"true then false", []string{"--plugin-mode=true", "--plugin-mode=false"}, false},
		{"false then bare flag", []string{"--plugin-mode=false", "--plugin-mode"}, true},
		{"bare flag then false", []string{"--plugin-mode", "--plugin-mode=false"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isPluginModeArg(tc.args); got != tc.want {
				t.Fatalf("isPluginModeArg(%v) = %v, want %v", tc.args, got, tc.want)
			}
		})
	}
}
