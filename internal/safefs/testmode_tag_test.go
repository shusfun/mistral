//go:build mistral_testsandbox

package safefs

import "testing"

func TestBuildTagEnablesSandboxTestMode(t *testing.T) {
	if !buildTagSandbox {
		t.Fatal("expected buildTagSandbox to be true when built with -tags mistral_testsandbox")
	}
	if !IsTestMode() {
		t.Fatal("expected IsTestMode() to be true when built with -tags mistral_testsandbox")
	}
}
