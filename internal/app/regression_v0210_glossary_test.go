package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/shusfun/mistral/internal/store"
)

func TestRegressionV0210GlossaryRejectAllHTTP(t *testing.T) {
	a := fixtureApp(t)
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("store nil")
	}

	// Cross-layer negative: unauthorized request must return 401.
	unauthReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:19820/api/v1/glossary/reject", bytes.NewBufferString(`{"all":true,"target_lang":"zh-CN"}`))
	unauthReq.Host = "127.0.0.1:19820"
	unauthReq.Header.Set("Content-Type", "application/json")
	unauthRec := httptest.NewRecorder()
	a.Handler().ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthorized reject status = %d, want 401; body=%s", unauthRec.Code, unauthRec.Body.String())
	}

	// Existing single invalid ID validation must still return 400 glossary_invalid_entry.
	invRec := doAdminJSON(t, a, http.MethodPost, "/api/v1/glossary/reject", map[string]any{"id": 0})
	if invRec.Code != http.StatusBadRequest || !strings.Contains(invRec.Body.String(), "glossary_invalid_entry") {
		t.Fatalf("invalid id reject = %d %s, want 400 glossary_invalid_entry", invRec.Code, invRec.Body.String())
	}

	// Prepare 2 pending zh-CN terms, 1 active manual term (plus seeded contract/lane/envelope/runner), and 1 pending ja term.
	for _, en := range []string{"v0210pendalpha", "v0210pendbeta"} {
		if _, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
			EN:          en,
			TargetLang:  "zh-CN",
			Translation: "待确认译名",
			Source:      "auto",
			Status:      "pending",
			Confidence:  0.6,
		}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
		EN:          "v0210manualkeep",
		TargetLang:  "zh-CN",
		Translation: "手动保留",
		Source:      "manual",
		Status:      "active",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
		EN:          "v0210japend",
		TargetLang:  "ja",
		Translation: "候補",
		Source:      "auto",
		Status:      "pending",
		Confidence:  0.7,
	}); err != nil {
		t.Fatal(err)
	}

	// Batch reject all pending zh-CN entries.
	rec := doAdminJSON(t, a, http.MethodPost, "/api/v1/glossary/reject", map[string]any{
		"all":         true,
		"target_lang": "zh-CN",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("reject all status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		OK       bool   `json:"ok"`
		Rejected int64  `json:"rejected"`
		BatchID  string `json:"batch_id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode reject all resp: %v body=%s", err, rec.Body.String())
	}
	if !resp.OK || resp.Rejected != 2 || resp.BatchID == "" {
		t.Fatalf("unexpected reject all resp: %+v", resp)
	}

	// GET /api/v1/glossary confirms counts.pending == 0 and manual active entries untouched.
	listRec := doAdminJSON(t, a, http.MethodGet, "/api/v1/glossary?target_lang=zh-CN", nil)
	if listRec.Code != http.StatusOK {
		t.Fatalf("list glossary status = %d, body=%s", listRec.Code, listRec.Body.String())
	}
	var listResp struct {
		Counts  store.GlossaryCounts  `json:"counts"`
		Entries []store.GlossaryEntry `json:"entries"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("decode list resp: %v", err)
	}
	if listResp.Counts.Pending != 0 {
		t.Fatalf("counts.pending = %d, want 0", listResp.Counts.Pending)
	}
	foundManual := false
	for _, e := range listResp.Entries {
		if e.ENNorm == "v0210manualkeep" && e.Status == "active" {
			foundManual = true
		}
	}
	if !foundManual {
		t.Fatalf("active manual entry missing after reject all: %+v", listResp.Entries)
	}

	// ja pending entry must remain untouched.
	_, jaCounts, err := st.ListGlossary(store.GlossaryFilter{TargetLang: "ja", Source: "pending"})
	if err != nil || jaCounts.Pending != 1 {
		t.Fatalf("ja pending should remain 1, got %+v err=%v", jaCounts, err)
	}
}

func TestRegressionV0210GlossaryExampleStripsQYPlaceholders(t *testing.T) {
	samples := []store.CacheSample{
		{Source: "__QY0__Fetch is the modern replacement for __QY1__: unlike __QY2__, which uses callbacks."},
		{Source: "__QY0__Fetch in Node.js is the modern replacement for __QY1__: unlike __QY2__, which uses callbacks."},
	}
	cands := extractCurateCandidates(samples, nil, map[string]bool{})
	if len(cands) == 0 {
		t.Fatalf("expected non-empty candidates from samples")
	}
	checked := 0
	for _, c := range cands {
		for _, ex := range c.Examples {
			checked++
			if strings.Contains(ex, "__QY") {
				t.Fatalf("candidate %q example still contains __QY placeholder: %q", c.EN, ex)
			}
			if !strings.Contains(ex, "Fetch") || !strings.Contains(ex, "callbacks") {
				t.Fatalf("candidate %q example lost readable semantics: %q", c.EN, ex)
			}
			if strings.Contains(ex, " :") || strings.Contains(ex, " ,") {
				t.Fatalf("candidate %q example has stray space before punctuation: %q", c.EN, ex)
			}
		}
	}
	if checked == 0 {
		t.Fatalf("expected at least one candidate example checked")
	}
}
