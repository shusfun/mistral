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
