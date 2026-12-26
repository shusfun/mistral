package app

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/shusfun/mistral/internal/store"
)

func statusGlossaryPending(t *testing.T, a *App) int {
	t.Helper()
	rec := doAdminJSON(t, a, "GET", "/api/v1/status", nil)
	if rec.Code != 200 {
		t.Fatalf("status code = %d body=%s", rec.Code, rec.Body.String())
	}
	var body struct {
		Glossary *struct {
			Pending *int `json:"pending"`
		} `json:"glossary"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Glossary == nil || body.Glossary.Pending == nil {
		t.Fatalf("status response lacks glossary.pending: %s", rec.Body.String())
	}
	return *body.Glossary.Pending
}

func TestStatusGlossaryPendingCount(t *testing.T) {
	a := fixtureApp(t)
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("translation store unavailable")
	}
	base := statusGlossaryPending(t, a)
	for i := 0; i < 3; i++ {
		if _, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
			EN: fmt.Sprintf("statuspending%d", i), TargetLang: "zh-CN",
			Translation: "待确认", Source: "auto", Status: "pending", Confidence: 0.5,
		}); err != nil {
			t.Fatal(err)
		}
	}
	if got := statusGlossaryPending(t, a); got != base+3 {
		t.Fatalf("glossary.pending = %d, want %d", got, base+3)
	}
}
