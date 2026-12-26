package app

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/shusfun/mistral/internal/catalog"
)

func TestReproStateJSONLegacyAbsolutePathsRemapOnRelocate(t *testing.T) {
	newDir := t.TempDir()
	oldDir := filepath.Join(t.TempDir(), "old-standalone-mistral")

	engineBinName := "mistralrs"
	if runtime.GOOS == "windows" {
		engineBinName = "mistralrs.exe"
	}
	relEngine := filepath.Join("engines", "v1", "cpu", engineBinName)
	relModel := filepath.Join("models", "fixture.gguf", "rev", "model.gguf")
	relPrevEngine := filepath.Join("engines", "v0", "cpu", engineBinName)

	newEngineAbs := filepath.Join(newDir, relEngine)
	newPrevEngineAbs := filepath.Join(newDir, relPrevEngine)
	newModelAbs := filepath.Join(newDir, relModel)
	for _, p := range []string{newEngineAbs, newPrevEngineAbs, newModelAbs} {
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
	}
	// Copy fixtureEngine so we can actually start inference after remapping.
	engineBytes, err := os.ReadFile(fixtureEngine)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newEngineAbs, engineBytes, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newPrevEngineAbs, engineBytes, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newModelAbs, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}

	oldEngineAbs := filepath.Join(oldDir, relEngine)
	oldPrevEngineAbs := filepath.Join(oldDir, relPrevEngine)
	oldModelAbs := filepath.Join(oldDir, relModel)

	state := persistedState{
		Config: Config{
			Token:          randomToken(),
			Backend:        "cpu",
			Model:          "fixture.gguf",
			ModelVersion:   "rev",
			Engine:         oldEngineAbs,
			PreviousEngine: oldPrevEngineAbs,
			EngineVersion:  "v1",
			IdleMinutes:    10,
		},
		Installed: []Installed{
			{Asset: catalog.Asset{Kind: "engine", ID: "engine-cpu", Version: "v1", Backend: "cpu"}, Path: oldEngineAbs},
			{Asset: catalog.Asset{Kind: "model", ID: "fixture.gguf", Version: "rev", Format: "gguf", SHA256: strings.Repeat("a", 64)}, Path: oldModelAbs},
		},
	}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(newDir, "state.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := New("127.0.0.1:0", newDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	defer a.Close()

	if a.config.Engine != newEngineAbs {
		t.Fatalf("config.Engine = %q, want remapped %q", a.config.Engine, newEngineAbs)
	}
	if a.config.PreviousEngine != newPrevEngineAbs {
		t.Fatalf("config.PreviousEngine = %q, want remapped %q", a.config.PreviousEngine, newPrevEngineAbs)
	}
	if a.installed[0].Path != newEngineAbs {
		t.Fatalf("installed[0].Path = %q, want remapped %q", a.installed[0].Path, newEngineAbs)
	}
	if a.installed[1].Path != newModelAbs {
		t.Fatalf("installed[1].Path = %q, want remapped %q", a.installed[1].Path, newModelAbs)
	}

	// Verify state.json persisted relative paths.
	savedRaw, err := os.ReadFile(filepath.Join(newDir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	var saved persistedState
	if err := json.Unmarshal(savedRaw, &saved); err != nil {
		t.Fatal(err)
	}
	wantRelEngine := filepath.ToSlash(relEngine)
	wantRelPrevEngine := filepath.ToSlash(relPrevEngine)
	wantRelModel := filepath.ToSlash(relModel)
	if saved.Config.Engine != wantRelEngine {
		t.Fatalf("persisted config.Engine = %q, want relative %q", saved.Config.Engine, wantRelEngine)
	}
	if saved.Config.PreviousEngine != wantRelPrevEngine {
		t.Fatalf("persisted config.PreviousEngine = %q, want relative %q", saved.Config.PreviousEngine, wantRelPrevEngine)
	}
	if saved.Installed[0].Path != wantRelEngine {
		t.Fatalf("persisted installed[0].Path = %q, want relative %q", saved.Installed[0].Path, wantRelEngine)
	}
	if saved.Installed[1].Path != wantRelModel {
		t.Fatalf("persisted installed[1].Path = %q, want relative %q", saved.Installed[1].Path, wantRelModel)
	}

	// Start inference using the remapped engine and model, then stop and delete the model.
	if err := a.ensureEngine(context.Background(), "remap-test"); err != nil {
		t.Fatalf("ensureEngine after remap failed: %v", err)
	}
	a.stopEngine()
	if err := a.deleteModel("fixture.gguf", "rev"); err != nil {
		t.Fatalf("deleteModel after remap failed: %v", err)
	}
	if _, err := os.Stat(newModelAbs); !os.IsNotExist(err) {
		t.Fatalf("expected remapped model deleted, stat err = %v", err)
	}
}

func TestStateJSONExternalUserModelNotRemapped(t *testing.T) {
	dataDir := t.TempDir()
	externalDir := t.TempDir()
	externalModel := filepath.Join(externalDir, "models", "user-imported.gguf")
	if err := os.MkdirAll(filepath.Dir(externalModel), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(externalModel, []byte("user-model"), 0600); err != nil {
		t.Fatal(err)
	}
	externalPlain := filepath.Join(externalDir, "my-custom.gguf")
	if err := os.WriteFile(externalPlain, []byte("plain-model"), 0600); err != nil {
		t.Fatal(err)
	}

	state := persistedState{
		Config: Config{
			Token:       randomToken(),
			Backend:     "cpu",
			Model:       "user-imported.gguf",
			IdleMinutes: 10,
		},
		Installed: []Installed{
			{Asset: catalog.Asset{Kind: "model", ID: "user-imported.gguf", Version: "v1", Format: "gguf"}, Path: externalModel},
			{Asset: catalog.Asset{Kind: "model", ID: "my-custom.gguf", Version: "v1", Format: "gguf"}, Path: externalPlain},
		},
	}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "state.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := New("127.0.0.1:0", dataDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	defer a.Close()

	if a.installed[0].Path != externalModel {
		t.Fatalf("external model with models/ segment was mis-mapped: got %q, want %q", a.installed[0].Path, externalModel)
	}
	if a.installed[1].Path != externalPlain {
		t.Fatalf("external model without known segment was mis-mapped: got %q, want %q", a.installed[1].Path, externalPlain)
	}

	savedRaw, err := os.ReadFile(filepath.Join(dataDir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	var saved persistedState
	if err := json.Unmarshal(savedRaw, &saved); err != nil {
		t.Fatal(err)
	}
	if saved.Installed[0].Path != externalModel {
		t.Fatalf("persisted external model path changed: got %q, want %q", saved.Installed[0].Path, externalModel)
	}
	if saved.Installed[1].Path != externalPlain {
		t.Fatalf("persisted external plain path changed: got %q, want %q", saved.Installed[1].Path, externalPlain)
	}
}

func TestStateJSONExternalExistingModelNotHijackedAndDotDotRejected(t *testing.T) {
	dataDir := t.TempDir()
	externalDir := t.TempDir()
	rel := filepath.Join("models", "shared", "rev", "model.gguf")
	externalModel := filepath.Join(externalDir, rel)
	internalSameModel := filepath.Join(dataDir, rel)
	for _, p := range []string{externalModel, internalSameModel} {
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("weights"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	dotDotPath := t.TempDir() + string(filepath.Separator) + "missing" + string(filepath.Separator) + "models" + string(filepath.Separator) + "shared" + string(filepath.Separator) + ".." + string(filepath.Separator) + "shared" + string(filepath.Separator) + "rev" + string(filepath.Separator) + "model.gguf"

	state := persistedState{
		Config: Config{
			Token:       randomToken(),
			Backend:     "cpu",
			Model:       "shared.gguf",
			IdleMinutes: 10,
		},
		Installed: []Installed{
			{Asset: catalog.Asset{Kind: "model", ID: "shared.gguf", Version: "rev", Format: "gguf"}, Path: externalModel},
			{Asset: catalog.Asset{Kind: "model", ID: "dotdot.gguf", Version: "rev", Format: "gguf"}, Path: dotDotPath},
		},
	}
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "state.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := New("127.0.0.1:0", dataDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	defer a.Close()

	if a.installed[0].Path != externalModel {
		t.Fatalf("existing external model was hijacked to %q, want %q", a.installed[0].Path, externalModel)
	}
	if a.installed[1].Path != dotDotPath {
		t.Fatalf("path with .. segment was remapped to %q, want unchanged %q", a.installed[1].Path, dotDotPath)
	}
}
