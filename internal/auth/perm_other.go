//go:build !windows

package auth

import "os"

func restrictDirToCurrentUser(dir string) error {
	return os.Chmod(dir, 0700)
}

func restrictFileToCurrentUser(path string) error {
	if _, err := os.Stat(path); err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	return os.Chmod(path, 0600)
}
