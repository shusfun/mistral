//go:build windows

package safefs

import "golang.org/x/sys/windows"

func ReplaceFile(staged, target string) error {
	if err := ValidatePath(staged); err != nil {
		return err
	}
	if err := ValidatePath(target); err != nil {
		return err
	}
	from, err := windows.UTF16PtrFromString(staged)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(from, to, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH)
}
