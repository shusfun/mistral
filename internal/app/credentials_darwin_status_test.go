//go:build darwin

package app

import (
	"errors"
	"testing"
)

func TestMapKeychainReadStatus(t *testing.T) {
	cases := []struct {
		name   string
		status int32
		want   error
	}{
		{"success", 0, nil},
		{"item_not_found", -25300, errCredentialNotFound},
		{"interaction_not_allowed", -25308, errCredentialLocked},
		{"auth_failed_locked_macos15", -25293, errCredentialLocked},
		{"other_error", -1, errCredentialDecryptFailed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := mapKeychainReadStatus(tc.status)
			if !errors.Is(got, tc.want) {
				t.Fatalf("mapKeychainReadStatus(%d) = %v, want %v", tc.status, got, tc.want)
			}
		})
	}
}
