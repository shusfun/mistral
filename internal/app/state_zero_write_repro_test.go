package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/catalog"
	"github.com/shusfun/mistral/internal/store"
)

func TestReproPluginModeWakeCloseZeroStateWrites(t *testing.T) {
	dir := t.TempDir()
	engineName := "mistralrs"
	if runtime.GOOS == "windows" {
		engineName = "mistralrs.exe"
	}
	relEngine := filepath.ToSlash(filepath.Join("engines", "v1", "cpu", engineName))
	relModel := filepath.ToSlash(filepath.Join("models", "fixture.gguf", "rev", "model.gguf"))
	for _, rel := range []string{relEngine, relModel} {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("stub"), 0600); err != nil {
			t.Fatal(err)
		}
	}

	protTok, err := protectSecretForMode(randomToken(), true)
	if err != nil {
		t.Fatal(err)
	}
	state := persistedState{
		Config: Config{
			Theme:             "system",
			Backend:           "cpu",
			Model:             "fixture.gguf",
			ModelVersion:      "rev",
			Engine:            relEngine,
			EngineVersion:     "v1",
			AutoStart:         true,
			IdleMinutes:       pluginDefaultIdleMinutes,
			TranslateRouting:  "local-first",
			CloudServiceType:  "chat",
			DefaultTargetLang: "zh-CN",
			CacheBudgetBytes:  store.DefaultModelBudgetBytes,
		},
		Installed: []Installed{
			{Asset: catalog.Asset{Kind: "engine", ID: "engine-cpu", Version: "v1", Backend: "cpu"}, Path: relEngine},
			{Asset: catalog.Asset{Kind: "model", ID: "fixture.gguf", Version: "rev", Format: "gguf"}, Path: relModel},
		},
		Operations: nil,
	}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	statePath := filepath.Join(dir, "state.json")
	if err := os.WriteFile(statePath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	secretsRaw, err := json.MarshalIndent(persistedSecrets{
		Schema:          secretsSchemaVersionPlugin,
		Token:           protTok,
		ExtensionTokens: []ExtensionGrant{},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	secretsPath := filepath.Join(dir, secretsFileName)
	if err := os.WriteFile(secretsPath, secretsRaw, 0600); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-5 * time.Second).Truncate(time.Second)
	if err := os.Chtimes(statePath, past, past); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(secretsPath, past, past); err != nil {
		t.Fatal(err)
	}

	before := snapshotDirFiles(t, dir)

	for round := 1; round <= 3; round++ {
		a, err := NewPlugin("127.0.0.1:0", dir)
		if err != nil {
			t.Fatalf("round %d NewPlugin failed: %v", round, err)
		}
		a.Close()
	}

	after := snapshotDirFiles(t, dir)
	for name, aStat := range after {
		bStat, existed := before[name]
		if !existed {
			t.Errorf("wake/close created unexpected file %q (size=%d)", name, aStat.size)
			continue
		}
		if aStat.size != bStat.size || !aStat.modTime.Equal(bStat.modTime) {
			t.Errorf("wake/close modified file %q: size %d -> %d, mtime %v -> %v",
				name, bStat.size, aStat.size, bStat.modTime, aStat.modTime)
		}
	}
	for name := range before {
		if _, exists := after[name]; !exists {
			t.Errorf("wake/close removed file %q", name)
		}
	}
}

func TestLegacyStateWritesOnceThenSkips(t *testing.T) {
	dir := t.TempDir()
	relModel := filepath.ToSlash(filepath.Join("models", "legacy.gguf", "v1", "model.gguf"))
	absModel := filepath.Join(dir, filepath.FromSlash(relModel))
	if err := os.MkdirAll(filepath.Dir(absModel), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(absModel, []byte("legacy-model"), 0600); err != nil {
		t.Fatal(err)
	}

	protTok, err := protectSecretForMode(randomToken(), true)
	if err != nil {
		t.Fatal(err)
	}
	// Missing defaults (Theme, TranslateRouting, CloudServiceType, DefaultTargetLang,
	// CacheBudgetBytes, ModelVersion), legacy token in state.json, and absolute path inside dataDir.
	state := map[string]any{
		"config": map[string]any{
			"token":        protTok,
			"backend":      "cpu",
			"model":        "legacy.gguf",
			"idle_minutes": pluginDefaultIdleMinutes,
		},
		"installed": []Installed{
			{Asset: catalog.Asset{Kind: "model", ID: "legacy.gguf", Version: "v1", Format: "gguf"}, Path: absModel},
		},
	}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	statePath := filepath.Join(dir, "state.json")
	if err := os.WriteFile(statePath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-5 * time.Second).Truncate(time.Second)
	if err := os.Chtimes(statePath, past, past); err != nil {
		t.Fatal(err)
	}

	a1, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("first NewPlugin failed: %v", err)
	}
	a1.Close()

	afterFirstInfo, err := os.Stat(statePath)
	if err != nil {
		t.Fatalf("stat state.json after first boot: %v", err)
	}
	if afterFirstInfo.ModTime().Equal(past) {
		t.Fatalf("expected legacy state.json to be rewritten on first boot, but mtime stayed %v", past)
	}
	savedRaw, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	var saved persistedState
	if err := json.Unmarshal(savedRaw, &saved); err != nil {
		t.Fatal(err)
	}
	if len(saved.Installed) != 1 || saved.Installed[0].Path != relModel {
		t.Fatalf("expected legacy absolute path persisted as relative %q, got %+v", relModel, saved.Installed)
	}
	if saved.Config.Theme == "" || saved.Config.TranslateRouting == "" || saved.Config.DefaultTargetLang == "" {
		t.Fatalf("expected defaults populated on first boot, got %+v", saved.Config)
	}

	// Backdate all files so a second boot rewrite is unambiguously detected even on coarse FS clocks.
	past2 := time.Now().Add(-3 * time.Second).Truncate(time.Second)
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, ent := range entries {
		if !ent.IsDir() {
			p := filepath.Join(dir, ent.Name())
			if err := os.Chtimes(p, past2, past2); err != nil {
				t.Fatal(err)
			}
		}
	}
	beforeSecond := snapshotDirFiles(t, dir)

	a2, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("second NewPlugin failed: %v", err)
	}
	a2.Close()

	afterSecond := snapshotDirFiles(t, dir)
	for name, aStat := range afterSecond {
		bStat, existed := beforeSecond[name]
		if !existed {
			t.Errorf("second boot created unexpected file %q (size=%d)", name, aStat.size)
			continue
		}
		if aStat.size != bStat.size || !aStat.modTime.Equal(bStat.modTime) {
			t.Errorf("second boot modified file %q: size %d -> %d, mtime %v -> %v",
				name, bStat.size, aStat.size, bStat.modTime, aStat.modTime)
		}
	}
}
