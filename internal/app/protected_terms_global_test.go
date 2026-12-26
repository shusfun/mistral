package app

import (
	"encoding/json"
	"reflect"
	"testing"

	"github.com/shusfun/mistral/internal/store"
)

// U2 结论「不等价、保留机制、编辑入口挪到词库页」：词库页必须拿到不受 target_lang/source/q
// 与 keep_original 去重影响的全局保护词原值，否则「编辑展示视图再整表回写 POST /api/v1/settings」
// 会静默删掉与当前视图重名的全局词。
func TestProtectedTermsGlobalFieldUnaffectedByGlossaryView(t *testing.T) {
	a := fixtureApp(t)
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("store unavailable")
	}
	want := []string{"Novara", "novara", "GlobalOnly"}
	if w := doAdminJSON(t, a, "POST", "/api/v1/settings", map[string]any{"protected_terms": want}); w.Code != 200 {
		t.Fatalf("POST /api/v1/settings failed: %d %s", w.Code, w.Body.String())
	}
	if _, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
		EN: "Novara", TargetLang: "zh-CN", KeepOriginal: true, Source: "manual", Status: "active", Confidence: 1.0,
	}); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{"?target_lang=zh-CN", "?target_lang=zh-CN&source=manual", "?target_lang=ja", "?target_lang=zh-CN&q=Glob"} {
		w := doAdminJSON(t, a, "GET", "/api/v1/glossary"+q, nil)
		if w.Code != 200 {
			t.Fatalf("GET /api/v1/glossary%s: %d %s", q, w.Code, w.Body.String())
		}
		var body struct {
			Global []string `json:"protected_terms_global"`
			Limits struct {
				MaxItems int `json:"max_items"`
				MaxBytes int `json:"max_bytes"`
			} `json:"protected_terms_limits"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(body.Global, want) {
			t.Fatalf("%s: protected_terms_global=%v want %v", q, body.Global, want)
		}
		if body.Limits.MaxItems != maxProtectedTerms || body.Limits.MaxBytes != maxProtectedTermBytes {
			t.Fatalf("%s: limits=%+v", q, body.Limits)
		}
	}
	// 词库页按原值整表回写后，全局词一个不少。
	if w := doAdminJSON(t, a, "POST", "/api/v1/settings", map[string]any{"protected_terms": want}); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if got := a.customProtectedTerms(); !reflect.DeepEqual(got, want) {
		t.Fatalf("round-trip lost terms: %v", got)
	}
}
