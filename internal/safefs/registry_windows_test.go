//go:build windows

package safefs

import (
	"errors"
	"testing"

	"golang.org/x/sys/windows/registry"
)

func TestNegativePluginModeBlocksOpenRegistryKeyWriteOnRun(t *testing.T) {
	SetPluginMode(true)
	t.Cleanup(func() { SetPluginMode(false) })

	for _, key := range []string{
		`Software\Microsoft\Windows\CurrentVersion\Run`,
		`software\microsoft\windows\currentversion\run\sub`,
		`Software\Microsoft\Windows\CurrentVersion\RunOnce`,
	} {
		if _, err := OpenRegistryKeyWrite(registry.CURRENT_USER, key, registry.SET_VALUE); !errors.Is(err, ErrPluginModeAutostartBlocked) {
			t.Fatalf("OpenRegistryKeyWrite(%q) in plugin mode = %v, want ErrPluginModeAutostartBlocked", key, err)
		}
	}
	// Non-Run keys still hit ErrRegistryWriteBlocked in test mode.
	if _, err := OpenRegistryKeyWrite(registry.CURRENT_USER, `Software\mistral`, registry.SET_VALUE); !errors.Is(err, ErrRegistryWriteBlocked) {
		t.Fatalf("OpenRegistryKeyWrite(non-Run) in plugin mode = %v, want ErrRegistryWriteBlocked", err)
	}
}
