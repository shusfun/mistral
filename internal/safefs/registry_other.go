//go:build !windows

package safefs

import "errors"

func SetWindowsRunValue(subKey, valueName, value string, enabled bool) error {
	if IsPluginMode() {
		return ErrPluginModeAutostartBlocked
	}
	if err := ValidateRegistryWrite(); err != nil {
		return err
	}
	return errors.New("autostart_failed")
}
