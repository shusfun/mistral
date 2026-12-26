//go:build windows

package auth

import (
	"os"

	"golang.org/x/sys/windows"
)

func setProtectedDACL(path string, sddl string) error {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		dacl,
		nil,
	)
}

func currentUserSID() (string, error) {
	tu, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", err
	}
	return tu.User.Sid.String(), nil
}

func restrictDirToCurrentUser(dir string) error {
	sid, err := currentUserSID()
	if err != nil {
		return err
	}
	return setProtectedDACL(dir, "D:P(A;OICI;FA;;;"+sid+")")
}

func restrictFileToCurrentUser(path string) error {
	if _, err := os.Stat(path); err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	sid, err := currentUserSID()
	if err != nil {
		return err
	}
	return setProtectedDACL(path, "D:P(A;;FA;;;"+sid+")")
}
