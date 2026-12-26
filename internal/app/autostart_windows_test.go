//go:build windows

package app

import (
	"errors"
	"testing"

	"github.com/shusfun/mistral/internal/safefs"
)

func TestAutostartBlockedInTestMode(t *testing.T) {
	if err := setLaunchAtLogin(true); !errors.Is(err, safefs.ErrRegistryWriteBlocked) {
		t.Fatalf("setLaunchAtLogin(true) expected ErrRegistryWriteBlocked, got: %v", err)
	}
	if err := setLaunchAtLogin(false); !errors.Is(err, safefs.ErrRegistryWriteBlocked) {
		t.Fatalf("setLaunchAtLogin(false) expected ErrRegistryWriteBlocked, got: %v", err)
	}
}

func TestStandaloneSetLaunchAtLoginUsesRegistry(t *testing.T) {
	type call struct {
		subKey    string
		valueName string
		value     string
		enabled   bool
	}
	var calls []call
	prev := windowsRunValueWriter
	windowsRunValueWriter = func(subKey, valueName, value string, enabled bool) error {
		calls = append(calls, call{subKey: subKey, valueName: valueName, value: value, enabled: enabled})
		return nil
	}
	t.Cleanup(func() { windowsRunValueWriter = prev })

	if safefs.IsPluginMode() {
		t.Fatal("expected standalone mode (safefs.IsPluginMode() == false)")
	}
	if err := setLaunchAtLogin(true); err != nil {
		t.Fatalf("standalone setLaunchAtLogin(true) failed: %v", err)
	}
	if err := setLaunchAtLogin(false); err != nil {
		t.Fatalf("standalone setLaunchAtLogin(false) failed: %v", err)
	}
	if len(calls) != 2 {
		t.Fatalf("expected 2 registry calls, got %d", len(calls))
	}
	if calls[0].subKey != `Software\Microsoft\Windows\CurrentVersion\Run` || calls[0].valueName != "mistral" || !calls[0].enabled || calls[0].value == "" {
		t.Fatalf("unexpected enable call: %+v", calls[0])
	}
	if calls[1].subKey != `Software\Microsoft\Windows\CurrentVersion\Run` || calls[1].valueName != "mistral" || calls[1].enabled {
		t.Fatalf("unexpected disable call: %+v", calls[1])
	}
}
