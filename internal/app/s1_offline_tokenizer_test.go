package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func envMap(env []string) map[string]string {
	out := make(map[string]string, len(env))
	for _, entry := range env {
		k, v, _ := strings.Cut(entry, "=")
		out[k] = v
	}
	return out
}

func hasArgPair(args []string, flag, want string) bool {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == flag && args[i+1] == want {
			return true
		}
	}
	return false
}

func hasArg(args []string, flag string) bool {
	for _, a := range args {
		if a == flag {
			return true
		}
	}
	return false
}

func TestS1OfflineTokenizerUsesLocalFileAndOfflineEnv(t *testing.T) {
	dir := t.TempDir()
	modelDir := filepath.Join(dir, "models", "HY-MT1.5-1.8B-Q4_K_M.gguf", "rev1")
	if err := os.MkdirAll(modelDir, 0700); err != nil {
		t.Fatal(err)
	}
	modelPath := filepath.Join(modelDir, "HY-MT1.5-1.8B-Q4_K_M.gguf")
	tokPath := filepath.Join(modelDir, "tokenizer.json")
	if err := os.WriteFile(modelPath, []byte("gguf"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tokPath, []byte(`{"version":"1.0","model":{}}`), 0600); err != nil {
		t.Fatal(err)
	}

	a := fixtureApp(t)
	a.dataDir = dir
	tokArgs, warning, offline := a.resolveHYMTTokenizerArgs(context.Background(), "HY-MT1.5-1.8B-Q4_K_M.gguf", modelPath)
	if warning != "" {
		t.Fatalf("expected no warning when local tokenizer exists, got %q", warning)
	}
	if !offline {
		t.Fatalf("expected offline=true when local tokenizer exists")
	}
	if !hasArgPair(tokArgs, "-t", tokPath) {
		t.Fatalf("expected -t %s in args, got %v", tokPath, tokArgs)
	}
	if hasArg(tokArgs, "--tok-model-id") {
		t.Fatalf("did not expect --tok-model-id when local tokenizer exists, got %v", tokArgs)
	}

	env := envMap(engineEnvironment("cuda", dir))
	if env["HF_HUB_OFFLINE"] != "1" {
		t.Fatalf("expected HF_HUB_OFFLINE=1, got %q", env["HF_HUB_OFFLINE"])
	}
}

func TestS1OfflineTokenizerFallsBackWithWarningWhenMissing(t *testing.T) {
	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "offline", http.StatusServiceUnavailable)
	}))
	defer failSrv.Close()

	dir := t.TempDir()
	modelDir := filepath.Join(dir, "models", "HY-MT1.5-1.8B-Q4_K_M.gguf", "rev1")
	if err := os.MkdirAll(modelDir, 0700); err != nil {
		t.Fatal(err)
	}
	modelPath := filepath.Join(modelDir, "HY-MT1.5-1.8B-Q4_K_M.gguf")
	if err := os.WriteFile(modelPath, []byte("gguf"), 0600); err != nil {
		t.Fatal(err)
	}

	a := fixtureApp(t)
	a.dataDir = dir
	a.catalog.HTTP = failSrv.Client()
	oldBase := tokenizerAPIBase
	tokenizerAPIBase = failSrv.URL
	defer func() { tokenizerAPIBase = oldBase }()

	tokArgs, warning, offline := a.resolveHYMTTokenizerArgs(context.Background(), "HY-MT1.5-1.8B-Q4_K_M.gguf", modelPath)
	if warning != "tokenizer_local_fallback" {
		t.Fatalf("expected warning tokenizer_local_fallback, got %q", warning)
	}
	if offline {
		t.Fatalf("expected offline=false when falling back to --tok-model-id")
	}
	if !hasArgPair(tokArgs, "--tok-model-id", hyMTTokenizerRepo) {
		t.Fatalf("expected --tok-model-id %s in fallback args, got %v", hyMTTokenizerRepo, tokArgs)
	}
	env := envMap(engineEnvironmentWithOffline("cuda", dir, offline))
	if env["HF_HUB_OFFLINE"] == "1" {
		t.Fatalf("did not expect HF_HUB_OFFLINE=1 on fallback path")
	}
}
