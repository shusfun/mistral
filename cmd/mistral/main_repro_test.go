package main

import (
	"bytes"
	"errors"
	"flag"
	"testing"
)

func TestReproHelpReturnsErrHelp(t *testing.T) {
	for _, arg := range []string{"-h", "--help"} {
		t.Run(arg, func(t *testing.T) {
			var buf bytes.Buffer
			_, err := parseCLI([]string{arg}, nil, &buf)
			if !errors.Is(err, flag.ErrHelp) {
				t.Fatalf("parseCLI([%q]) err = %v, want flag.ErrHelp", arg, err)
			}
		})
	}
}
