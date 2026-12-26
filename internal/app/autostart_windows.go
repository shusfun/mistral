//go:build windows

package app

import (
	"errors"
	"fmt"
	"os"

	"github.com/shusfun/mistral/internal/safefs"
)

var windowsRunValueWriter = safefs.SetWindowsRunValue

func setLaunchAtLogin(enabled bool) error {
	value := ""
	if enabled {
		exePath, err := os.Executable()
		if err != nil || exePath == "" {
			return errors.New("autostart_failed")
		}
		value = fmt.Sprintf(`"%s" --tray`, exePath)
	}
	if err := windowsRunValueWriter(`Software\Microsoft\Windows\CurrentVersion\Run`, "mistral", value, enabled); err != nil {
		if safefs.IsGuardError(err) {
			return err
		}
		return errors.New("autostart_failed")
	}
	return nil
}
