//go:build windows

package branding

import (
	"errors"
	"testing"

	"github.com/shusfun/mistral/internal/safefs"
)

func TestUpdateUninstallRegistryBlockedInTestMode(t *testing.T) {
	if err := updateUninstallRegistry(`C:\fake\mistral.exe`, "v0.2.0"); !errors.Is(err, safefs.ErrRegistryWriteBlocked) {
		t.Fatalf("updateUninstallRegistry expected ErrRegistryWriteBlocked, got: %v", err)
	}
}
