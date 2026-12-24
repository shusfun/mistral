package desktop

import (
	"testing"

	"github.com/shusfun/mistral/internal/safefs"
)

func TestReproPluginModeBlocksUpdateGuard(t *testing.T) {
	safefs.SetPluginMode(true)
	t.Cleanup(func() { safefs.SetPluginMode(false) })

	if _, err := RestoreLaunch(); err == nil || err.Error() != "plugin_managed_lifecycle" {
		t.Fatalf("RestoreLaunch in plugin mode = %v, want plugin_managed_lifecycle", err)
	}
	if err := RunGuard("nonexistent.json"); err == nil || err.Error() != "plugin_managed_lifecycle" {
		t.Fatalf("RunGuard in plugin mode = %v, want plugin_managed_lifecycle", err)
	}
	if _, err := prepareGuard(nil, "0.2.0", "", false); err == nil || err.Error() != "plugin_managed_lifecycle" {
		t.Fatalf("prepareGuard in plugin mode = %v, want plugin_managed_lifecycle", err)
	}
}
