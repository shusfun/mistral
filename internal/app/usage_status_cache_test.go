package app

import (
	"encoding/json"
	"testing"

	"github.com/shusfun/mistral/internal/store"
)

func readStatusUsage(t *testing.T, a *App) store.UsageStoreView {
	t.Helper()
	w := request(t, a, "GET", "/api/v1/status", "", true)
	if w.Code != 200 {
		t.Fatalf("GET /api/v1/status: %d %s", w.Code, w.Body.String())
	}
	var out struct {
		TranslationStore struct {
			Usage store.UsageStoreView `json:"usage"`
		} `json:"translation_store"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	return out.TranslationStore.Usage
}

func TestUsageStatusCacheInvalidation(t *testing.T) {
	a := fixtureApp(t)
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("ensureTranslationStore returned nil")
	}

	// 1. Prime status cache.
	u0 := readStatusUsage(t, a)
	if u0.TotalCloudRequests != 0 {
		t.Fatalf("initial TotalCloudRequests = %d, want 0", u0.TotalCloudRequests)
	}

	// 2. RecordUsage must invalidate the 60s storeStatusCache immediately.
	if err := st.RecordUsage(store.UsageAttempt{
		Channel:          "cloud",
		ModelKey:         "gpt-4o",
		PromptTokens:     120,
		CompletionTokens: 30,
		Chars:            200,
	}); err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}
	u1 := readStatusUsage(t, a)
	if u1.TotalCloudRequests != 1 || u1.TotalPromptTokens != 120 || u1.TotalCompletionTokens != 30 {
		t.Fatalf("after RecordUsage status usage stale: %+v", u1)
	}

	// 3. ClearUsage must also invalidate the 60s storeStatusCache immediately.
	if err := st.ClearUsage(); err != nil {
		t.Fatalf("ClearUsage: %v", err)
	}
	u2 := readStatusUsage(t, a)
	if u2.TotalCloudRequests != 0 || u2.TotalPromptTokens != 0 || u2.TotalCompletionTokens != 0 {
		t.Fatalf("after ClearUsage status usage stale: %+v", u2)
	}
}
