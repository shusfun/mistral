package main

import (
	"testing"
)

func TestIsPluginModeArg(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want bool
	}{
		{"empty", nil, false},
		{"default flags", []string{"--no-open", "--addr", "127.0.0.1:19820"}, false},
		{"plugin mode", []string{"--plugin-mode", "--data-dir", "C:\\tmp\\d"}, true},
		{"single dash", []string{"-plugin-mode"}, true},
		{"equals true", []string{"--plugin-mode=true"}, true},
		{"equals 1", []string{"--plugin-mode=1"}, true},
		{"equals false", []string{"--plugin-mode=false"}, false},
		{"equals 0", []string{"--plugin-mode=0"}, false},
		{"value of data-dir", []string{"--data-dir", "--plugin-mode"}, false},
		{"value of extension-dir", []string{"--extension-dir", "--plugin-mode"}, false},
		{"after separator", []string{"--", "--plugin-mode"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isPluginModeArg(tc.args); got != tc.want {
				t.Fatalf("isPluginModeArg(%v) = %v, want %v", tc.args, got, tc.want)
			}
		})
	}
}

func TestParseCLIDefaultStandalone(t *testing.T) {
	cfg, err := parseCLI(nil, nil, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.addr != defaultListenAddr {
		t.Fatalf("addr = %q, want %q", cfg.addr, defaultListenAddr)
	}
	if cfg.noOpen || cfg.tray || cfg.pluginMode || cfg.quit || cfg.dataDir != "" || cfg.extensionDir != "" {
		t.Fatalf("unexpected standalone defaults: %+v", cfg)
	}
}

func TestParseCLITrayAndExtensionDir(t *testing.T) {
	cfg, err := parseCLI([]string{"--tray"}, nil, nil)
	if err != nil {
		t.Fatalf("unexpected error for --tray: %v", err)
	}
	if !cfg.tray || cfg.pluginMode {
		t.Fatalf("expected tray=true pluginMode=false, got %+v", cfg)
	}
	cfg2, err := parseCLI([]string{"--plugin-mode", "--data-dir", "/tmp/d", "--extension-dir", "/tmp/ext"}, nil, nil)
	if err != nil {
		t.Fatalf("unexpected error for --extension-dir: %v", err)
	}
	if cfg2.extensionDir != "/tmp/ext" {
		t.Fatalf("extensionDir = %q, want /tmp/ext", cfg2.extensionDir)
	}
}

func TestParseCLIPluginMode(t *testing.T) {
	t.Run("requires data-dir", func(t *testing.T) {
		if _, err := parseCLI([]string{"--plugin-mode"}, nil, nil); err == nil {
			t.Fatal("expected error when --data-dir is missing in --plugin-mode")
		}
		if _, err := parseCLI([]string{"--plugin-mode", "--data-dir", "   "}, nil, nil); err == nil {
			t.Fatal("expected error when --data-dir is blank in --plugin-mode")
		}
	})

	t.Run("forces noOpen and keeps dataDir", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--plugin-mode", "--data-dir", "/tmp/mistral-plugin"}, nil, nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !cfg.pluginMode || !cfg.noOpen {
			t.Fatalf("expected pluginMode=true and noOpen=true, got %+v", cfg)
		}
		if cfg.dataDir != "/tmp/mistral-plugin" {
			t.Fatalf("dataDir = %q, want /tmp/mistral-plugin", cfg.dataDir)
		}
	})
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

	t.Run("ignores MISTRAL_PORT in standalone mode", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--no-open"}, envPort("21000"), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.addr != defaultListenAddr {
			t.Fatalf("addr = %q, want %q", cfg.addr, defaultListenAddr)
		}
	})

	t.Run("allows port 0 from MISTRAL_PORT", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--plugin-mode", "--data-dir", "/tmp/d"}, envPort("0"), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.addr != "127.0.0.1:0" {
			t.Fatalf("addr = %q, want 127.0.0.1:0", cfg.addr)
		}
	})

	t.Run("blank MISTRAL_PORT falls back to default", func(t *testing.T) {
		cfg, err := parseCLI(nil, envPort("   "), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.addr != defaultListenAddr {
			t.Fatalf("addr = %q, want %q", cfg.addr, defaultListenAddr)
		}
	})

	t.Run("explicit addr overrides MISTRAL_PORT", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--addr", "127.0.0.1:22222"}, envPort("21000"), nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.addr != "127.0.0.1:22222" {
			t.Fatalf("addr = %q, want 127.0.0.1:22222", cfg.addr)
		}
	})

	t.Run("explicit addr overrides invalid MISTRAL_PORT", func(t *testing.T) {
		cfg, err := parseCLI([]string{"--addr", "::1:22222"}, envPort("not-a-port"), nil)
		// Missing brackets for IPv6 should fail; bracketed IPv6 should succeed.
		if err == nil {
			t.Fatalf("expected unbracketed IPv6 error, got %+v", cfg)
		}
		cfg, err = parseCLI([]string{"--addr", "[::1]:22222"}, envPort("not-a-port"), nil)
		if err != nil {
			t.Fatalf("unexpected error for IPv6 loopback: %v", err)
		}
		if cfg.addr != "[::1]:22222" {
			t.Fatalf("addr = %q, want [::1]:22222", cfg.addr)
		}
	})

	for _, bad := range []string{"abc", "-1", "65536", "0.0.0.0:19820", "19820x"} {
		t.Run("rejects invalid MISTRAL_PORT in plugin mode "+bad, func(t *testing.T) {
			if _, err := parseCLI([]string{"--plugin-mode", "--data-dir", "/tmp/d"}, envPort(bad), nil); err == nil {
				t.Fatalf("expected error for MISTRAL_PORT=%q", bad)
			}
		})
	}

	for _, bad := range []string{"", "0.0.0.0:19820", "localhost:19820", "example.com:19820", "127.0.0.1:99999"} {
		t.Run("rejects non-loopback or invalid addr "+bad, func(t *testing.T) {
			if _, err := parseCLI([]string{"--addr", bad}, nil, nil); err == nil {
				t.Fatalf("expected error for --addr=%q", bad)
			}
		})
	}
}
