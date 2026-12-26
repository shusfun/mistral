package main

import (
	"bytes"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestRunQuitNoInstance(t *testing.T) {
	var stderr bytes.Buffer
	code := runQuit(cliConfig{addr: "127.0.0.1:19820", dataDir: "d"}, func(string, string, bool, time.Duration) error {
		return errors.New("manager_connection_failed")
	}, &stderr)
	if code != 3 {
		t.Fatalf("code = %d, want 3", code)
	}
	if !strings.Contains(stderr.String(), "没有找到正在运行的实例") {
		t.Fatalf("stderr = %q, want substring '没有找到正在运行的实例'", stderr.String())
	}
}

func TestRunQuitTimeout(t *testing.T) {
	var stderr bytes.Buffer
	code := runQuit(cliConfig{addr: "127.0.0.1:19820", dataDir: "d"}, func(string, string, bool, time.Duration) error {
		return errors.New("quit_timeout")
	}, &stderr)
	if code != 4 {
		t.Fatalf("code = %d, want 4", code)
	}
	if !strings.Contains(stderr.String(), "quit_timeout") {
		t.Fatalf("stderr = %q, want substring 'quit_timeout'", stderr.String())
	}
}

func TestRunQuitOtherError(t *testing.T) {
	var stderr bytes.Buffer
	code := runQuit(cliConfig{addr: "127.0.0.1:19820", dataDir: "d"}, func(string, string, bool, time.Duration) error {
		return errors.New("unexpected_failure")
	}, &stderr)
	if code != 1 {
		t.Fatalf("code = %d, want 1", code)
	}
	if !strings.Contains(stderr.String(), "unexpected_failure") {
		t.Fatalf("stderr = %q, want substring 'unexpected_failure'", stderr.String())
	}
}

func TestRunQuitSuccess(t *testing.T) {
	var stderr bytes.Buffer
	var gotAddr, gotDir string
	var gotPlugin bool
	var gotTimeout time.Duration
	code := runQuit(cliConfig{addr: "127.0.0.1:19999", dataDir: "dir-x", pluginMode: true}, func(addr, dir string, plugin bool, timeout time.Duration) error {
		gotAddr, gotDir, gotPlugin, gotTimeout = addr, dir, plugin, timeout
		return nil
	}, &stderr)
	if code != 0 {
		t.Fatalf("code = %d, want 0", code)
	}
	if stderr.Len() != 0 {
		t.Fatalf("expected empty stderr on success, got %q", stderr.String())
	}
	if gotAddr != "127.0.0.1:19999" || gotDir != "dir-x" || !gotPlugin || gotTimeout != 10*time.Second {
		t.Fatalf("unexpected args forwarded: addr=%q dir=%q plugin=%v timeout=%v", gotAddr, gotDir, gotPlugin, gotTimeout)
	}
}
