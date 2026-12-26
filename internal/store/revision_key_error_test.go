package store

import (
	"path/filepath"
	"testing"
)

func TestDeleteRevisionInvalidKeyLowercase(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "t.db"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	for _, bad := range []string{"", "not-hex", "001122"} {
		err := st.DeleteRevision(bad)
		if err == nil || err.Error() != "invalid_revision_key" {
			t.Fatalf("DeleteRevision(%q) err = %v, want invalid_revision_key", bad, err)
		}
	}
}
