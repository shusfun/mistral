package app

import (
	"encoding/json"
	"testing"
)

// 空库时 protected_terms_global 必须是 []，不能是 null：前端用「数组 vs 缺省」区分「空列表」和「没读到」，
// 收到 null 会一直卡在「正在加载」并禁用编辑（WD 截图 glossary-terms__empty）。
func TestGlossaryProtectedTermsGlobalEmptyIsArray(t *testing.T) {
	a := fixtureApp(t)
	a.config.ProtectedTerms = nil
	rec := doAdminJSON(t, a, "GET", "/api/v1/glossary?target_lang=zh-CN", nil)
	if rec.Code != 200 {
		t.Fatalf("code=%d body=%s", rec.Code, rec.Body.String())
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if got := string(body["protected_terms_global"]); got != "[]" {
		t.Fatalf("protected_terms_global = %s, want []", got)
	}
}
