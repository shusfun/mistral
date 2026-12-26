package app

import (
	"errors"
	"testing"

	"github.com/shusfun/mistral/internal/safefs"
)

func TestReproPluginModeBlocksAutostart(t *testing.T) {
	safefs.SetPluginMode(true)
	t.Cleanup(func() { safefs.SetPluginMode(false) })

	if err := setLaunchAtLogin(true); !errors.Is(err, safefs.ErrPluginModeAutostartBlocked) {
		t.Fatalf("plugin mode setLaunchAtLogin(true) = %v, want ErrPluginModeAutostartBlocked", err)
	}
	if err := setLaunchAtLogin(false); !errors.Is(err, safefs.ErrPluginModeAutostartBlocked) {
		t.Fatalf("plugin mode setLaunchAtLogin(false) = %v, want ErrPluginModeAutostartBlocked", err)
	}
}
