package app

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPhase2NativeEndpoints(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	h := a.Handler()

	// 1. POST /api/v1/models/import validates input and starts import operation.
	t.Run("models_import", func(t *testing.T) {
		wEmpty := doAdminJSON(t, a, http.MethodPost, "/api/v1/models/import", map[string]any{"source": ""})
		if wEmpty.Code != http.StatusBadRequest {
			t.Fatalf("empty source = %d, want 400", wEmpty.Code)
		}

		wMissing := doAdminJSON(t, a, http.MethodPost, "/api/v1/models/import", map[string]any{"source": filepath.Join(t.TempDir(), "missing.gguf")})
		if wMissing.Code != http.StatusNotFound {
			t.Fatalf("missing source = %d, want 404", wMissing.Code)
		}

		badFile := filepath.Join(t.TempDir(), "not-a-model.txt")
		if err := os.WriteFile(badFile, []byte("hello"), 0600); err != nil {
			t.Fatal(err)
		}
		wBad := doAdminJSON(t, a, http.MethodPost, "/api/v1/models/import", map[string]any{"source": badFile})
		if wBad.Code != http.StatusBadRequest {
			t.Fatalf("unsupported format = %d, want 400", wBad.Code)
		}

		ggufPath := filepath.Join(t.TempDir(), "sample-q4.gguf")
		if err := os.WriteFile(ggufPath, []byte("GGUF-test-payload"), 0600); err != nil {
			t.Fatal(err)
		}
		wOK := doAdminJSON(t, a, http.MethodPost, "/api/v1/models/import", map[string]any{"source": ggufPath})
		if wOK.Code != http.StatusAccepted {
			t.Fatalf("valid gguf import = %d %s, want 202", wOK.Code, wOK.Body.String())
		}
		var op Operation
		if err := json.Unmarshal(wOK.Body.Bytes(), &op); err != nil || op.ID == "" {
			t.Fatalf("expected operation with id, got %s", wOK.Body.String())
		}
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			done := false
			for _, cur := range a.operationSnapshot() {
				if cur.ID == op.ID && (cur.State == "success" || cur.State == "done" || cur.State == "completed" || cur.State == "failed" || cur.State == "cancelled") {
					if cur.State != "success" && cur.State != "done" && cur.State != "completed" {
						t.Fatalf("import operation ended in state %q: %s", cur.State, cur.Error)
					}
					done = true
					break
				}
			}
			if done {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		found := false
		for _, in := range a.installedSnapshot() {
			if in.Kind == "model" && strings.HasSuffix(in.Path, "sample-q4.gguf") {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("imported gguf model not found in installed snapshot")
		}
	})

	// 2. POST /api/v1/packs/import supports JSON staged file path for admin.
	t.Run("packs_import_json_path", func(t *testing.T) {
		rawPackLines := []byte("{\"source\":\"berth\",\"translation\":\"泊位\"}\n")
		var gzBuf bytes.Buffer
		gw := gzip.NewWriter(&gzBuf)
		_, _ = gw.Write(rawPackLines)
		_ = gw.Close()
		sum := sha256.Sum256(gzBuf.Bytes())
		manifestLine, _ := json.Marshal(map[string]any{
			"manifest": map[string]any{
				"format":            "qingyi-pack-v1",
				"id":                "native-test-pack",
				"version":           1,
				"baseVersion":       nil,
				"kind":              "full",
				"sourceLang":        "auto",
				"targetLang":        "zh-CN",
				"domain":            "*",
				"entries":           1,
				"uncompressedBytes": len(rawPackLines),
				"blocks": []map[string]any{{
					"file":              "block-0.jsonl.gz",
					"sha256":            hex.EncodeToString(sum[:]),
					"bytes":             gzBuf.Len(),
					"uncompressedBytes": len(rawPackLines),
					"entries":           1,
				}},
			},
		})
		blockLine, _ := json.Marshal(map[string]string{
			"file": "block-0.jsonl.gz",
			"data": base64.StdEncoding.EncodeToString(gzBuf.Bytes()),
		})
		packPayload := append(append(manifestLine, '\n'), append(blockLine, '\n')...)

		packPath := filepath.Join(t.TempDir(), "sample.jsonl")
		if err := os.WriteFile(packPath, packPayload, 0600); err != nil {
			t.Fatal(err)
		}

		w := doAdminJSON(t, a, http.MethodPost, "/api/v1/packs/import", map[string]any{
			"path":   packPath,
			"source": "sample.jsonl",
		})
		if w.Code != http.StatusOK {
			t.Fatalf("json pack import = %d %s, want 200", w.Code, w.Body.String())
		}
		if !bytes.Contains(w.Body.Bytes(), []byte(`"native-test-pack"`)) {
			t.Fatalf("expected manifest id in response, got %s", w.Body.String())
		}

		wBad := doAdminJSON(t, a, http.MethodPost, "/api/v1/packs/import", map[string]any{"path": ""})
		if wBad.Code != http.StatusBadRequest {
			t.Fatalf("empty pack path = %d, want 400", wBad.Code)
		}

		// Relative paths and paths inside dataDir must be rejected by path_guard.
		wRel := doAdminJSON(t, a, http.MethodPost, "/api/v1/packs/import", map[string]any{"path": "relative/pack.jsonl"})
		if wRel.Code != http.StatusBadRequest {
			t.Fatalf("relative pack path = %d, want 400", wRel.Code)
		}
		secretFile := filepath.Join(a.dataDir, "config.json")
		wForbidden := doAdminJSON(t, a, http.MethodPost, "/api/v1/packs/import", map[string]any{"path": secretFile})
		if wForbidden.Code != http.StatusForbidden {
			t.Fatalf("dataDir pack path = %d, want 403", wForbidden.Code)
		}
		wImgForbidden := doAdminJSON(t, a, http.MethodPost, "/api/v1/translate", map[string]any{
			"image_path":  secretFile,
			"target_lang": "zh-CN",
		})
		if wImgForbidden.Code != http.StatusForbidden {
			t.Fatalf("dataDir image_path = %d, want 403", wImgForbidden.Code)
		}
		wModForbidden := doAdminJSON(t, a, http.MethodPost, "/api/v1/models/import", map[string]any{
			"source": secretFile,
		})
		if wModForbidden.Code != http.StatusForbidden {
			t.Fatalf("dataDir model source = %d, want 403", wModForbidden.Code)
		}
		// Parent directory of dataDir and traversal/UNC paths must also be rejected.
		if _, _, err := validateReadableLocalPath(filepath.Dir(a.dataDir), true, a.dataDir); err == nil {
			t.Fatalf("expected parent of dataDir to be rejected when allowDir=true")
		}
		if _, _, err := validateReadableLocalPath(filepath.Join(t.TempDir(), "sub", "..", "sample.jsonl"), false, a.dataDir); err == nil {
			t.Fatalf("expected raw .. traversal segment to be rejected")
		}
		if !pathHasForbiddenComponent(`\\server\share\x.gguf`) || !pathHasForbiddenComponent(`/\server/share/x.gguf`) {
			t.Fatalf("expected UNC/mixed-slash prefixes to be rejected")
		}
	})

	// 3. POST /api/v1/translate validates image_path and rejects dual image inputs.
	t.Run("translate_image_path_validation", func(t *testing.T) {
		wDual := doAdminJSON(t, a, http.MethodPost, "/api/v1/translate", map[string]any{
			"image_base64": "aGVsbG8=",
			"image_path":   filepath.Join(t.TempDir(), "img.png"),
			"target_lang":  "zh-CN",
		})
		if wDual.Code != http.StatusBadRequest {
			t.Fatalf("dual image input = %d, want 400", wDual.Code)
		}

		wMissing := doAdminJSON(t, a, http.MethodPost, "/api/v1/translate", map[string]any{
			"image_path":  filepath.Join(t.TempDir(), "missing.png"),
			"target_lang": "zh-CN",
		})
		if wMissing.Code != http.StatusBadRequest {
			t.Fatalf("missing image_path = %d, want 400", wMissing.Code)
		}
	})

	// 4. Status and OCR status omit removed screenshot fields.
	t.Run("screenshot_fields_removed", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:19820/api/v1/status", nil)
		req.Header.Set("Authorization", "Bearer "+a.token())
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d", w.Code)
		}
		if strings.Contains(w.Body.String(), "screenshot_hotkey") || strings.Contains(w.Body.String(), "platform_capture") {
			t.Fatalf("removed screenshot fields still present in status: %s", w.Body.String())
		}
	})
}
