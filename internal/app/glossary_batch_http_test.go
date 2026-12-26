package app

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/shusfun/mistral/internal/store"
)

func seedAppPendingGlossary(t *testing.T, a *App, terms ...string) []int64 {
	t.Helper()
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("ensureTranslationStore returned nil")
	}
	ids := make([]int64, 0, len(terms))
	for _, en := range terms {
		e, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
			EN:          en,
			TargetLang:  "zh-CN",
			Translation: "译_" + en,
			Source:      "auto",
			Status:      "pending",
			Confidence:  0.8,
		})
		if err != nil {
			t.Fatalf("UpsertGlossaryEntry(%s): %v", en, err)
		}
		ids = append(ids, e.ID)
	}
	return ids
}

func TestGlossaryBatchHTTP(t *testing.T) {
	t.Run("requires_admin_auth", func(t *testing.T) {
		a := fixtureApp(t)
		w := request(t, a, "POST", "/api/v1/glossary/batch", `{"ids":[1],"action":"adopt"}`, false)
		if w.Code != 401 && w.Code != 403 {
			t.Fatalf("unauthenticated status = %d %s, want 401/403", w.Code, w.Body.String())
		}
	})

	t.Run("validation_errors", func(t *testing.T) {
		a := fixtureApp(t)
		// invalid action
		w := request(t, a, "POST", "/api/v1/glossary/batch", `{"ids":[1],"action":"unknown"}`, true)
		if w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_json") {
			t.Fatalf("invalid_action: %d %s", w.Code, w.Body.String())
		}
		// empty ids
		w = request(t, a, "POST", "/api/v1/glossary/batch", `{"ids":[],"action":"adopt"}`, true)
		if w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_json") {
			t.Fatalf("invalid_ids: %d %s", w.Code, w.Body.String())
		}
		// too many ids (>500)
		many := make([]string, 501)
		for i := range many {
			many[i] = fmt.Sprintf("%d", i+1)
		}
		w = request(t, a, "POST", "/api/v1/glossary/batch", `{"ids":[`+strings.Join(many, ",")+`],"action":"adopt"}`, true)
		if w.Code != 400 || !strings.Contains(w.Body.String(), "glossary_batch_too_large") {
			t.Fatalf("too_many_ids: %d %s", w.Code, w.Body.String())
		}
	})

	t.Run("adopt_partial_and_cache_invalidated", func(t *testing.T) {
		a := fixtureApp(t)
		ids := seedAppPendingGlossary(t, a, "batch_one", "batch_two")
		// Prime glossary cache before batch adopt (store seeds built-in terms on open).
		idxBefore := a.glossaryIndexForLang("zh-CN")
		beforeCount := 0
		if idxBefore != nil {
			beforeCount = len(idxBefore.entries)
		}
		for _, e := range idxBefore.entries {
			if e.entry.ID == ids[0] || e.entry.ID == ids[1] {
				t.Fatalf("pending entry %d unexpectedly active before batch adopt", e.entry.ID)
			}
		}
		body := fmt.Sprintf(`{"ids":[%d,999999,%d],"action":"adopt"}`, ids[0], ids[1])
		w := request(t, a, "POST", "/api/v1/glossary/batch", body, true)
		if w.Code != 200 {
			t.Fatalf("batch adopt: %d %s", w.Code, w.Body.String())
		}
		var out struct {
			Done   int `json:"done"`
			Failed []struct {
				ID   int64  `json:"id"`
				Code string `json:"code"`
			} `json:"failed"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		if out.Done != 2 || len(out.Failed) != 1 || out.Failed[0].ID != 999999 || out.Failed[0].Code != "glossary_entry_not_found" {
			t.Fatalf("unexpected response: %+v", out)
		}
		// Cache must have been invalidated so newly adopted entries are visible.
		idxAfter := a.glossaryIndexForLang("zh-CN")
		if idxAfter == nil || len(idxAfter.entries) != beforeCount+2 {
			t.Fatalf("expected glossary cache entries=%d after batch adopt, got %d", beforeCount+2, len(idxAfter.entries))
		}
	})

	t.Run("all_failed_returns_200_done_0", func(t *testing.T) {
		a := fixtureApp(t)
		_ = a.ensureTranslationStore()
		w := request(t, a, "POST", "/api/v1/glossary/batch", `{"ids":[40001,40002],"action":"delete"}`, true)
		if w.Code != 200 {
			t.Fatalf("all failed status = %d %s, want 200", w.Code, w.Body.String())
		}
		var out struct {
			Done   int              `json:"done"`
			Failed []map[string]any `json:"failed"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		if out.Done != 0 || len(out.Failed) != 2 {
			t.Fatalf("unexpected response: %+v", out)
		}
	})

	t.Run("reject_and_delete", func(t *testing.T) {
		a := fixtureApp(t)
		ids := seedAppPendingGlossary(t, a, "rej_a", "del_b")
		w := request(t, a, "POST", "/api/v1/glossary/batch", fmt.Sprintf(`{"ids":[%d],"action":"reject"}`, ids[0]), true)
		if w.Code != 200 {
			t.Fatalf("batch reject: %d %s", w.Code, w.Body.String())
		}
		w = request(t, a, "POST", "/api/v1/glossary/batch", fmt.Sprintf(`{"ids":[%d],"action":"delete"}`, ids[1]), true)
		if w.Code != 200 {
			t.Fatalf("batch delete: %d %s", w.Code, w.Body.String())
		}
		entries, _, err := a.ensureTranslationStore().ListGlossary(store.GlossaryFilter{TargetLang: "zh-CN"})
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if e.ID == ids[0] || e.ID == ids[1] {
				t.Fatalf("expected ids %v to be absent from non-rejected entries, found %+v", ids, e)
			}
		}
	})
}
