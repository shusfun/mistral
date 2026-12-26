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
	"os/exec"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"

	"github.com/shusfun/mistral/internal/store"
)

func TestDictionarySyncPriorityAndDesktopTranslateRouting(t *testing.T) {
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	var cloudHits atomic.Int32
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"云端译文结果"}}]}`))
	}))
	defer cloudSrv.Close()

	a.mu.Lock()
	a.config.AutoStart = false
	a.config.Channels = []Channel{{
		ID:       "ch_test1",
		Label:    "Test Cloud",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloudSrv.URL,
		APIKey:   "sk-test-cloud",
		Model:    "Qwen/Qwen3-8B",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"local", "ch_test1"}
	a.mu.Unlock()

	h := a.Handler()
	doAuth := func(method, path string, payload any) *httptest.ResponseRecorder {
		var body []byte
		if payload != nil {
			body, _ = json.Marshal(payload)
		}
		req := httptest.NewRequest(method, "http://127.0.0.1:19820"+path, bytes.NewReader(body))
		req.Host = "127.0.0.1:19820"
		req.Header.Set("Authorization", "Bearer "+a.token())
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// 1. Save user revision & import qingyi-pack-v1 dictionary pack into SQLite store
	revResp := doAuth("POST", "/api/v1/revisions", map[string]any{
		"source":      "Hello world",
		"translation": "人工修订问候",
		"source_lang": "en",
		"target_lang": "zh-CN",
		"domain":      "*",
	})
	if revResp.Code != 200 {
		t.Fatalf("revision save failed: %d %s", revResp.Code, revResp.Body.String())
	}

	rawPackLines := []byte("{\"source\":\"Hello world\",\"translation\":\"词库问候\"}\n{\"source\":\"Zero-copy buffer\",\"translation\":\"零拷贝缓冲区\"}")
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	_, _ = gw.Write(rawPackLines)
	_ = gw.Close()
	sum := sha256.Sum256(gzBuf.Bytes())
	manifestLine, _ := json.Marshal(map[string]any{
		"manifest": map[string]any{
			"format":            "qingyi-pack-v1",
			"id":                "glossary-core",
			"version":           1,
			"baseVersion":       nil,
			"kind":              "full",
			"sourceLang":        "auto",
			"targetLang":        "zh-CN",
			"domain":            "*",
			"entries":           2,
			"uncompressedBytes": len(rawPackLines),
			"blocks": []map[string]any{{
				"file":              "block-0.jsonl.gz",
				"sha256":            hex.EncodeToString(sum[:]),
				"bytes":             gzBuf.Len(),
				"uncompressedBytes": len(rawPackLines),
				"entries":           2,
			}},
		},
	})
	blockLine, _ := json.Marshal(map[string]string{
		"file": "block-0.jsonl.gz",
		"data": base64.StdEncoding.EncodeToString(gzBuf.Bytes()),
	})
	packPayload := append(append(manifestLine, '\n'), append(blockLine, '\n')...)
	packReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/packs/import", bytes.NewReader(packPayload))
	packReq.Host = "127.0.0.1:19820"
	packReq.Header.Set("Authorization", "Bearer "+a.token())
	packRec := httptest.NewRecorder()
	h.ServeHTTP(packRec, packReq)
	if packRec.Code != 200 {
		t.Fatalf("pack import failed: %d %s", packRec.Code, packRec.Body.String())
	}

	// 2. Verify revision beats dictionary, and local-only NEVER calls CloudAPIURL when local runtime is stopped!
	localOnlyResp := doAuth("POST", "/api/v1/translate", map[string]any{
		"text":        "Hello world\nZero-copy buffer\nUncached paragraph",
		"routing":     "local-only",
		"target_lang": "zh-CN",
	})
	if localOnlyResp.Code != 200 {
		t.Fatalf("expected partial 200 from revision/dict hits, got %d: %s", localOnlyResp.Code, localOnlyResp.Body.String())
	}
	if cloudHits.Load() != 0 {
		t.Fatalf("strict local-only routing contacted cloud server %d times!", cloudHits.Load())
	}

	var trOut TranslateResponse
	if err := json.Unmarshal(localOnlyResp.Body.Bytes(), &trOut); err != nil {
		t.Fatal(err)
	}
	if len(trOut.Segments) != 3 {
		t.Fatalf("expected 3 segments, got %d", len(trOut.Segments))
	}
	if trOut.Segments[0].Translation != "人工修订问候" || trOut.Segments[0].Channel != "revision" {
		t.Fatalf("segment 0 expected revision hit, got %+v", trOut.Segments[0])
	}
	if trOut.Segments[1].Translation != "零拷贝缓冲区" || trOut.Segments[1].Channel != "dictionary" {
		t.Fatalf("segment 1 expected dictionary hit, got %+v", trOut.Segments[1])
	}
	if trOut.Segments[2].Error != "runtime_stopped" {
		t.Fatalf("segment 2 expected runtime_stopped error in local-only, got %+v", trOut.Segments[2])
	}

	// 3. Verify local-first falls back to cloud cleanly for uncached segment and reports fallback_reason
	localFirstResp := doAuth("POST", "/api/v1/translate", map[string]any{
		"text":        "Uncached paragraph",
		"routing":     "local-first",
		"target_lang": "zh-CN",
	})
	if localFirstResp.Code != 200 {
		t.Fatalf("local-first fallback failed: %d %s", localFirstResp.Code, localFirstResp.Body.String())
	}
	if err := json.Unmarshal(localFirstResp.Body.Bytes(), &trOut); err != nil {
		t.Fatal(err)
	}
	if trOut.FallbackReason != "runtime_stopped" || trOut.Segments[0].Channel != "cloud" || trOut.Segments[0].Translation != "云端译文结果" {
		t.Fatalf("unexpected local-first response: %+v", trOut)
	}

	// 4. Clear revisions and delete pack
	if r := doAuth("POST", "/api/v1/revisions/delete", map[string]any{"clear": true}); r.Code != 200 {
		t.Fatalf("revisions clear failed: %d", r.Code)
	}
	if r := doAuth("POST", "/api/v1/packs/delete", map[string]any{"id": "glossary-core"}); r.Code != 200 {
		t.Fatalf("pack delete failed: %d", r.Code)
	}
	st := a.ensureTranslationStore().Status()
	if st.Revisions != 0 || st.PackEntries != 0 {
		t.Fatalf("expected empty store after clear, got %+v", st)
	}
}

func TestOCRWorkerLifecycleAndPrivacyConfirmation(t *testing.T) {
	// Build tiny Go mock OCR HTTP worker executable to verify OCRSupervisor supervision & protocol
	workerSrc := filepath.Join(t.TempDir(), "mock_ocr.go")
	workerCode := `package main
import (
	"net/http"
	"os"
)
func main() {
	port := os.Getenv("MISTRAL_GUI_OCR_PORT")
	tok := os.Getenv("MISTRAL_GUI_OCR_TOKEN")
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
		_, _ = w.Write([]byte("{\"ok\":true}"))
	})
	mux.HandleFunc("/ocr", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-OCR-Token") != tok {
			w.WriteHeader(401)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("{\"lines\":[{\"text\":\"Mock OCR Line\",\"score\":0.99}]}"))
	})
	_ = http.ListenAndServe("127.0.0.1:"+port, mux)
}
`
	if err := os.WriteFile(workerSrc, []byte(workerCode), 0600); err != nil {
		t.Fatal(err)
	}
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	workerBin := filepath.Join(t.TempDir(), "mock_ocr"+ext)
	buildCmd := exec.Command("go", "build", "-tags", "mistral_testsandbox", "-o", workerBin, workerSrc)
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("failed to build mock OCR worker: %v\n%s", err, string(out))
	}

	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	sup := a.ensureOCRSupervisor()
	if err := os.MkdirAll(sup.dir, 0700); err != nil {
		t.Fatal(err)
	}
	sup.customExecPath = workerBin

	// Save a revision entry for "Mock OCR Line" so translation completes locally
	if _, _, err := a.ensureTranslationStore().SaveRevision(store.RevisionEntry{
		Source:      "Mock OCR Line",
		Translation: "模拟图片识别译文",
		SourceLang:  "auto",
		TargetLang:  "zh-CN",
		Domain:      "*",
	}); err != nil {
		t.Fatal(err)
	}

	h := a.Handler()
	samplePNG := base64.StdEncoding.EncodeToString([]byte("\x89PNG\r\n\x1a\nmock"))

	req1, _ := json.Marshal(map[string]any{
		"image_base64": samplePNG,
		"routing":      "local-first",
		"ready_only":   true,
	})
	r1 := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate", bytes.NewReader(req1))
	r1.Host = "127.0.0.1:19820"
	r1.Header.Set("Authorization", "Bearer "+a.token())
	w1 := httptest.NewRecorder()
	h.ServeHTTP(w1, r1)
	if w1.Code != 409 {
		t.Fatalf("expected 409 translation_model_not_ready, got %d: %s", w1.Code, w1.Body.String())
	}

	req2, _ := json.Marshal(map[string]any{
		"image_base64":        samplePNG,
		"routing":             "local-first",
		"confirm_cloud_image": true,
	})
	r2 := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate", bytes.NewReader(req2))
	r2.Host = "127.0.0.1:19820"
	r2.Header.Set("Authorization", "Bearer "+a.token())
	w2 := httptest.NewRecorder()
	h.ServeHTTP(w2, r2)
	if w2.Code != 200 {
		t.Fatalf("expected 200 OCR translate, got %d: %s", w2.Code, w2.Body.String())
	}
	var out TranslateResponse
	if err := json.Unmarshal(w2.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.OCRText != "Mock OCR Line" || len(out.Segments) != 1 || out.Segments[0].Translation != "模拟图片识别译文" {
		t.Fatalf("unexpected OCR translation output: %+v", out)
	}
	if a.config.CloudImageConfirmed || out.CloudConfirmationRequired {
		t.Fatal("dictionary-only translation must not request or persist cloud consent")
	}

	unavailableEngine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer unavailableEngine.Close()
	a.mu.Lock()
	a.config.AutoStart = false
	a.mu.Unlock()
	_ = a.ensureTranslationStore().ClearRevisions()
	ocrOnly := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate", bytes.NewReader(req2))
	ocrOnly.Header.Set("Authorization", "Bearer "+a.token())
	ocrOnlyResult := httptest.NewRecorder()
	h.ServeHTTP(ocrOnlyResult, ocrOnly)
	var partial TranslateResponse
	if err := json.Unmarshal(ocrOnlyResult.Body.Bytes(), &partial); err != nil {
		t.Fatal(err)
	}
	if ocrOnlyResult.Code != 200 || partial.OCRText != "Mock OCR Line" || len(partial.Segments) != 1 || partial.Segments[0].Error != "runtime_stopped" || partial.FallbackReason != "" {
		t.Fatalf("expected OCR text and local failure without a cloud fallback, got %d %+v", ocrOnlyResult.Code, partial)
	}
	if _, err := a.callChatModelSingle(ocrOnly.Context(), unavailableEngine.URL, "", "test", "test", "Mock OCR Line", "zh-CN", ""); err == nil || err.Error() != "engine_inference_failed" {
		t.Fatalf("expected local engine inference failure, got %v", err)
	}

	var cloudHits atomic.Int32
	cloud := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudHits.Add(1)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"云端翻译结果"}}]}`))
	}))
	defer cloud.Close()
	a.mu.Lock()
	a.config.Channels = []Channel{{
		ID:       "ch_test2",
		Label:    "Test Cloud 2",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  cloud.URL,
		APIKey:   "test-key",
		Model:    "test-model",
		Enabled:  true,
		Params:   defaultChannelParams(),
	}}
	a.config.RouteOrder = []string{"local", "ch_test2"}
	a.mu.Unlock()
	for _, routing := range []string{"local-first", "cloud-only"} {
		blocked := request(t, a, "POST", "/api/v1/translate", `{"text":"Fresh text","ready_only":true,"routing":"`+routing+`"}`, true)
		if blocked.Code != 409 || !bytes.Contains(blocked.Body.Bytes(), []byte("translation_model_not_ready")) || cloudHits.Load() != 0 {
			t.Fatalf("automatic %s request should require a ready local deployment: %d %s", routing, blocked.Code, blocked.Body.String())
		}
	}
	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"本地翻译结果"}}]}`))
	}))
	defer local.Close()
	process := &engineProcess{ready: make(chan struct{}), target: local.URL, modelID: "test-local"}
	close(process.ready)
	a.mu.Lock()
	a.engine = process
	a.state.State = "running"
	a.mu.Unlock()
	ready := request(t, a, "POST", "/api/v1/translate", string(req1), true)
	a.mu.Lock()
	a.engine = nil
	a.state.State = "stopped"
	active := a.state.Active
	a.mu.Unlock()
	if ready.Code != 200 || !bytes.Contains(ready.Body.Bytes(), []byte("本地翻译结果")) || cloudHits.Load() != 0 || active != 0 {
		t.Fatalf("ready-only OCR should use the local model and release its reservation: %d %s, active: %d", ready.Code, ready.Body.String(), active)
	}
	_ = a.ensureTranslationStore().ClearModelCache()
	withheld := request(t, a, "POST", "/api/v1/translate", `{"image_base64":"`+samplePNG+`","routing":"local-first"}`, true)
	var pending TranslateResponse
	if err := json.Unmarshal(withheld.Body.Bytes(), &pending); err != nil {
		t.Fatal(err)
	}
	if withheld.Code != 200 || !pending.CloudConfirmationRequired || pending.OCRText != "Mock OCR Line" || cloudHits.Load() != 0 {
		t.Fatalf("cloud consent must follow OCR without sending text, got %d %+v, cloud hits: %d", withheld.Code, pending, cloudHits.Load())
	}
	_, _, _ = a.ensureTranslationStore().SaveRevision(store.RevisionEntry{Source: "Known paragraph.", Translation: "词库译文", SourceLang: "auto", TargetLang: "zh-CN", Domain: "*"})
	edited := request(t, a, "POST", "/api/v1/translate", `{"text":"Known paragraph.\n\nNew paragraph.","ocr_derived":true,"routing":"local-first"}`, true)
	var editedPending TranslateResponse
	if err := json.Unmarshal(edited.Body.Bytes(), &editedPending); err != nil {
		t.Fatal(err)
	}
	if edited.Code != 200 || !editedPending.CloudConfirmationRequired || len(editedPending.Segments) != 2 || editedPending.Segments[0].Translation != "词库译文" || cloudHits.Load() != 0 {
		t.Fatalf("edited OCR should retain partial translations while waiting for consent: %d %+v", edited.Code, editedPending)
	}
	confirmed := request(t, a, "POST", "/api/v1/translate", string(req2), true)
	if confirmed.Code != 200 || cloudHits.Load() != 1 || !a.config.CloudImageConfirmed {
		t.Fatalf("expected one authorized fallback, got %d %s, cloud hits: %d", confirmed.Code, confirmed.Body.String(), cloudHits.Load())
	}
	sup.customExecPath = ""
	if err := sup.Delete(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(sup.dir); !os.IsNotExist(err) {
		t.Fatalf("expected OCR directory removed, got err=%v", err)
	}
}

func TestEmbeddedManageWorkbenchAssetsServeCleanly(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	h := a.Handler()
	r := httptest.NewRequest("GET", "http://127.0.0.1:19820/manage", nil)
	r.Host = "127.0.0.1:19820"
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatalf("GET /manage returned %d", w.Code)
	}
	html := w.Body.String()
	entries, err := web.ReadDir("static/assets")
	if err != nil || len(entries) == 0 {
		t.Fatalf("expected embedded static/assets files, err=%v", err)
	}
	for _, e := range entries {
		assetPath := "/manage/assets/" + e.Name()
		if !bytes.Contains([]byte(html), []byte(assetPath)) {
			t.Fatalf("index.html did not reference %s:\n%s", assetPath, html)
		}
		ar := httptest.NewRequest("GET", "http://127.0.0.1:19820"+assetPath, nil)
		ar.Host = "127.0.0.1:19820"
		aw := httptest.NewRecorder()
		h.ServeHTTP(aw, ar)
		if aw.Code != 200 || aw.Body.Len() == 0 {
			t.Fatalf("GET %s returned %d (len=%d)", assetPath, aw.Code, aw.Body.Len())
		}
	}
}
