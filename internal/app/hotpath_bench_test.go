package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/shusfun/mistral/internal/catalog"
	"github.com/shusfun/mistral/internal/store"
)

func hotpathFixtureData(b *testing.B) (*App, []store.GlossaryEntry, []string, []map[string]any, []byte) {
	b.Helper()
	a, err := New("127.0.0.1:19820", b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(a.Close)
	model := filepath.Join(a.dataDir, "model.gguf")
	if err := os.WriteFile(model, []byte("fixture"), 0600); err != nil {
		b.Fatal(err)
	}
	a.config.Backend = "cpu"
	a.config.Engine = fixtureEngine
	a.config.Model = "fixture.gguf"
	a.installed = []Installed{
		{Asset: catalog.Asset{Kind: "engine", Backend: "cpu"}, Path: fixtureEngine},
		{Asset: catalog.Asset{Kind: "model", ID: "fixture.gguf", Version: "rev", SHA256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}, Path: model},
	}

	st := a.ensureTranslationStore()
	if st == nil {
		b.Fatal("store nil")
	}

	// Build 810 active glossary entries including 88 keep_original terms, single words and multi-word phrases.
	entries := make([]store.GlossaryEntry, 0, 810)
	keepTerms := make([]string, 0, 88)
	baseWords := []string{
		"pipeline", "scheduler", "worker", "adapter", "breaker", "limiter", "gateway", "router",
		"cache", "ledger", "snapshot", "index", "token", "context", "timeout", "backoff",
		"retry", "fallback", "channel", "session", "stream", "batch", "segment", "glossary",
		"manifest", "contract", "policy", "schema", "payload", "header", "cursor", "offset",
		"buffer", "socket", "pool", "endpoint", "protocol", "model", "prompt", "output",
		"latency", "throughput", "queue", "priority", "viewport", "flight", "probe", "health",
		"metrics", "profile", "storage", "cleanup", "archive", "version", "release", "update",
		"binding", "service", "runtime", "engine", "device", "memory", "thread", "mutex",
		"atomic", "vector", "matrix", "parser", "lexer", "clause", "phrase", "clause",
	}
	for i := 0; i < 810; i++ {
		var en string
		if i%3 == 0 {
			en = fmt.Sprintf("%s %s%d", baseWords[i%len(baseWords)], "term", i)
		} else if i%5 == 0 {
			en = fmt.Sprintf("hotword%d-%s", i, baseWords[i%len(baseWords)])
		} else {
			en = fmt.Sprintf("gloss%d", i)
		}
		keep := i < 88
		if keep {
			keepTerms = append(keepTerms, en)
		}
		tr := fmt.Sprintf("术语%d", i)
		if keep {
			tr = ""
		}
		up := store.GlossaryUpsert{
			EN:           en,
			TargetLang:   "zh-CN",
			Translation:  tr,
			KeepOriginal: keep,
			Source:       "manual",
			Status:       "active",
		}
		e, err := st.UpsertGlossaryEntry(up)
		if err != nil {
			b.Fatalf("upsert glossary %d: %v", i, err)
		}
		entries = append(entries, e)
	}
	a.invalidateGlossaryCache()

	// Warm glossary index once before timing.
	_ = a.glossaryIndexForLang("zh-CN")

	sources := make([]string, 256)
	items := make([]map[string]any, 256)
	for i := 0; i < 256; i++ {
		k1 := keepTerms[i%len(keepTerms)]
		k2 := keepTerms[(i*7+3)%len(keepTerms)]
		g1 := entries[(i*11+88)%len(entries)].EN
		g2 := entries[(i*13+150)%len(entries)].EN
		src := fmt.Sprintf(
			"Paragraph %d describes how %s and %s interact with %s pipelines, routing %s through Service Worker API while checking Rust and TypeScript performance metrics.",
			i, k1, g1, g2, k2,
		)
		sources[i] = src
		items[i] = map[string]any{
			"source":      src,
			"source_lang": "en",
			"target_lang": "zh-CN",
			"domain":      "https://bench.example",
		}
	}
	payload, err := json.Marshal(map[string]any{
		"warmup": false,
		"items":  items,
	})
	if err != nil {
		b.Fatal(err)
	}
	return a, entries, sources, items, payload
}

func BenchmarkHotPath_MatchGlossary256(b *testing.B) {
	a, _, sources, _, _ := hotpathFixtureData(b)
	idx := a.glossaryIndexForLang("zh-CN")
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		total := 0
		for _, src := range sources {
			total += len(idx.match(src))
		}
		if total == 0 {
			b.Fatal("expected matches")
		}
	}
}

func BenchmarkHotPath_KeepsOriginal256(b *testing.B) {
	a, _, sources, _, _ := hotpathFixtureData(b)
	idx := a.glossaryIndexForLang("zh-CN")
	custom := a.customProtectedTerms()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		kept := 0
		for _, src := range sources {
			mg := idx.match(src)
			merged := mergeTermsWithGlossary(custom, mg)
			if keepsOriginal(src, merged) {
				kept++
			}
		}
		if kept == len(sources) {
			b.Fatal("unexpected all kept")
		}
	}
}

func BenchmarkHotPath_TranslateLookup256(b *testing.B) {
	a, _, _, _, payload := hotpathFixtureData(b)
	handler := a.Handler()
	token := "Bearer " + a.token()

	// Warm HTTP handler once.
	warmReq := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/lookup", bytes.NewReader(payload))
	warmReq.Host = "127.0.0.1:19820"
	warmReq.Header.Set("Authorization", token)
	warmReq.Header.Set("Content-Type", "application/json")
	warmW := httptest.NewRecorder()
	handler.ServeHTTP(warmW, warmReq)
	if warmW.Code != 200 {
		b.Fatalf("warmup lookup failed: %d %s", warmW.Code, warmW.Body.String())
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req := httptest.NewRequest("POST", "http://127.0.0.1:19820/api/v1/translate/lookup", bytes.NewReader(payload))
		req.Host = "127.0.0.1:19820"
		req.Header.Set("Authorization", token)
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 200 {
			b.Fatalf("lookup failed: %d %s", w.Code, w.Body.String())
		}
	}
}
