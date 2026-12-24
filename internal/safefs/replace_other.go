//go:build !windows

package safefs

func ReplaceFile(staged, target string) error {
	return Rename(staged, target)
}
