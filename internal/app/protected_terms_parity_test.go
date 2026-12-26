package app

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/shusfun/mistral/internal/store"
)

type paritySample struct {
	id         string
	category   string
	term       string // 配置到 A.config.ProtectedTerms 或 B.glossary(EN, KeepOriginal=true, target_lang=zh-CN)
	source     string
	targetLang string
}

type parityPromptCapture struct {
	mu            sync.Mutex
	systemPrompts []string
	deeplBodies   []string
}

func newParityCaptureServer(t *testing.T, cap *parityPromptCapture) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bodyBytes, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		if strings.HasSuffix(r.URL.Path, "/chat/completions") {
			var req struct {
				Messages []struct {
					Role    string `json:"role"`
					Content string `json:"content"`
				} `json:"messages"`
			}
			_ = json.Unmarshal(bodyBytes, &req)
			sys := ""
			for _, m := range req.Messages {
				if m.Role == "system" {
					sys = m.Content
					break
				}
			}
			cap.mu.Lock()
			cap.systemPrompts = append(cap.systemPrompts, sys)
			cap.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			resp := map[string]any{
				"choices": []map[string]any{
					{
						"message": map[string]any{
							"role":    "assistant",
							"content": `[{"id":"t0","text":"已翻译。"},{"id":"t1","text":"第二句。"}]`,
						},
					},
				},
			}
			_ = json.NewEncoder(w).Encode(resp)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/translate") {
			cap.mu.Lock()
			cap.deeplBodies = append(cap.deeplBodies, string(bodyBytes))
			cap.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"translations":[{"text":"已翻译。","detected_source_language":"EN"}]}`))
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func extractPromptKeepTerms(sys string) string {
	const prefix = "以及下列术语原文："
	idx := strings.Index(sys, prefix)
	if idx < 0 {
		return ""
	}
	rest := sys[idx+len(prefix):]
	if end := strings.Index(rest, "。"); end >= 0 {
		return rest[:end]
	}
	return rest
}

func extractPromptGlossaryLine(sys string) string {
	for _, line := range strings.Split(sys, "\n") {
		if strings.HasPrefix(line, "术语：") {
			return line
		}
	}
	return ""
}

func setupParityPair(t *testing.T, term string) (appA, appB *App) {
	t.Helper()
	appA = fixtureApp(t)
	appA.mu.Lock()
	appA.config.ProtectedTerms = []string{term}
	appA.mu.Unlock()
	_ = appA.ensureTranslationStore()

	appB = fixtureApp(t)
	appB.mu.Lock()
	appB.config.ProtectedTerms = nil
	appB.mu.Unlock()
	stB := appB.ensureTranslationStore()
	if stB == nil {
		t.Fatal("failed to open store for appB")
	}
	if _, err := stB.UpsertGlossaryEntry(store.GlossaryUpsert{
		EN:           term,
		TargetLang:   "zh-CN",
		KeepOriginal: true,
		Source:       "manual",
		Status:       "active",
		Confidence:   1.0,
	}); err != nil {
		t.Fatalf("upsert glossary term %q failed: %v", term, err)
	}
	appB.invalidateGlossaryCache()
	return appA, appB
}

func joinOrNone(items []string) string {
	if len(items) == 0 {
		return "-"
	}
	return strings.Join(items, ",")
}

func TestProtectedTermsParity(t *testing.T) {
	samples := []paritySample{
		{id: "code_useEffect", category: "代码标识", term: "useEffect", source: "Call useEffect to subscribe after render.", targetLang: "zh-CN"},
		{id: "code_go_mod", category: "代码标识", term: "go.mod", source: "Edit go.mod to declare the module path and dependencies.", targetLang: "zh-CN"},
		{id: "code_snake_case", category: "代码标识", term: "snake_case_name", source: "Pass snake_case_name as the parameter to the helper function.", targetLang: "zh-CN"},
		{id: "code_http2", category: "代码标识", term: "HTTP/2", source: "Enable HTTP/2 multiplexing for faster asset delivery across connections.", targetLang: "zh-CN"},
		{id: "brand_github", category: "品牌名(内置)", term: "GitHub", source: "Push the branch to GitHub before opening a pull request.", targetLang: "zh-CN"},
		{id: "brand_openai", category: "品牌名(内置)", term: "OpenAI", source: "Configure OpenAI credentials in the channel settings panel.", targetLang: "zh-CN"},
		{id: "brand_iphone", category: "品牌名(自定义)", term: "iPhone", source: "Test the responsive layout on an iPhone screen today.", targetLang: "zh-CN"},
		{id: "brand_novara", category: "品牌名(非内置非标识符)", term: "Novara", source: "Open Novara to check the deployment health status.", targetLang: "zh-CN"},
		{id: "case_github_lower", category: "大小写变体(内置)", term: "GitHub", source: "Push your code to github to trigger the checks.", targetLang: "zh-CN"},
		{id: "case_github_upper", category: "大小写变体(内置)", term: "GitHub", source: "Push your code to GITHUB to trigger the checks.", targetLang: "zh-CN"},
		{id: "case_novara_lower", category: "大小写变体(自定义)", term: "Novara", source: "Please open novara in the dashboard right now.", targetLang: "zh-CN"},
		{id: "case_novara_upper", category: "大小写变体(自定义)", term: "Novara", source: "Please open NOVARA in the dashboard right now.", targetLang: "zh-CN"},
		{id: "substr_go_google", category: "词中包含", term: "Go", source: "Search on Google for the latest release notes today.", targetLang: "zh-CN"},
		{id: "substr_go_goto", category: "词中包含", term: "Go", source: "Use the go-to shortcut to jump straight to definition.", targetLang: "zh-CN"},
		{id: "substr_go_lower_word", category: "词中包含(小写整词)", term: "Go", source: "Please go to settings and save your changes.", targetLang: "zh-CN"},
		{id: "phrase_vscode", category: "多词短语", term: "Visual Studio Code", source: "Open the workspace in Visual Studio Code for debugging.", targetLang: "zh-CN"},
		{id: "mixed_cjk", category: "中英混排", term: "Novara", source: "请在生产环境打开 Novara 并检查日志状态。", targetLang: "zh-CN"},
		{id: "only_novara", category: "整段仅该词", term: "Novara", source: "Novara", targetLang: "zh-CN"},
		{id: "only_novara_lower", category: "整段仅该词(小写)", term: "Novara", source: "novara", targetLang: "zh-CN"},
		{id: "only_vscode", category: "整段仅该词(多词)", term: "Visual Studio Code", source: "Visual Studio Code", targetLang: "zh-CN"},
		{id: "only_useEffect", category: "整段仅该词(代码)", term: "useEffect", source: "useEffect", targetLang: "zh-CN"},
		{id: "cache_purge_tip", category: "坏缓存清洗边界", term: "Novara", source: "Use Novara Novara Novara", targetLang: "zh-CN"},
		{id: "inflection_plural", category: "词形变化(复数)", term: "widget", source: "Drag multiple widgets into the canvas layout.", targetLang: "zh-CN"},
		{id: "lang_scope_ja", category: "目标语言隔离(ja)", term: "Novara", source: "Novara", targetLang: "ja"},
	}

	var cap parityPromptCapture
	srv := newParityCaptureServer(t, &cap)
	llmCh := Channel{
		ID:       "parity-llm",
		Kind:     "llm",
		Protocol: "openai_chat",
		BaseURL:  srv.URL + "/v1",
		APIKey:   "sk-parity-test",
		Model:    "gpt-4o-mini",
		Enabled:  true,
	}

	diffCount := map[string]int{}
	t.Logf("| id | category | term | lang | ①batchKeep(A vs B) | ①batchGloss(A vs B) | ②singleMatched(A vs B) | ③shield(A vs B) | ④keepsOrig(A vs B) | ⑤deeplMerge(A vs B) | ⑥badCache(A vs B) | ⑦glossaryHits(A vs B) |")
	t.Logf("|---|---|---|---|---|---|---|---|---|---|---|---|")

	for _, s := range samples {
		appA, appB := setupParityPair(t, s.term)

		mgA := appA.matchGlossary(s.targetLang, s.source)
		mgB := appB.matchGlossary(s.targetLang, s.source)
		extraA := extractKeepOriginalTerms(mgA)
		extraB := extractKeepOriginalTerms(mgB)
		baseA := getStaticTermMatcher(appA.customProtectedTerms())
		baseB := getStaticTermMatcher(appB.customProtectedTerms())

		// ① 批量云端路径：实际调用 translateCloudBatchOpts 抓真实 system prompt
		cap.mu.Lock()
		cap.systemPrompts = nil
		cap.mu.Unlock()
		resA := appA.translateCloudBatchOpts(context.Background(), llmCh, "", []string{s.source, "Second sentence."}, s.targetLang, "", [][]store.GlossaryEntry{mgA, nil}, false, false)
		if resA.err != nil {
			t.Fatalf("%s batch A failed: %v", s.id, resA.err)
		}
		cap.mu.Lock()
		sysA := ""
		if len(cap.systemPrompts) > 0 {
			sysA = cap.systemPrompts[len(cap.systemPrompts)-1]
		}
		cap.systemPrompts = nil
		cap.mu.Unlock()

		resB := appB.translateCloudBatchOpts(context.Background(), llmCh, "", []string{s.source, "Second sentence."}, s.targetLang, "", [][]store.GlossaryEntry{mgB, nil}, false, false)
		if resB.err != nil {
			t.Fatalf("%s batch B failed: %v", s.id, resB.err)
		}
		cap.mu.Lock()
		sysB := ""
		if len(cap.systemPrompts) > 0 {
			sysB = cap.systemPrompts[len(cap.systemPrompts)-1]
		}
		cap.mu.Unlock()

		bKeepA, bKeepB := extractPromptKeepTerms(sysA), extractPromptKeepTerms(sysB)
		bGlossA, bGlossB := extractPromptGlossaryLine(sysA), extractPromptGlossaryLine(sysB)
		if bKeepA != bKeepB {
			diffCount["batch_keep_rule"]++
		}
		if bGlossA != bGlossB {
			diffCount["batch_glossary_line"]++
		}

		// ② 单段云端路径传给 matchedProtectedTermsWithExtra 的结果
		singleA := matchedProtectedTermsWithExtra(s.source, baseA, extraA)
		singleB := matchedProtectedTermsWithExtra(s.source, baseB, extraB)
		if !reflect.DeepEqual(singleA, singleB) {
			diffCount["single_matched"]++
		}

		// ③ shieldTerms* 遮蔽与 unshieldTerms 还原
		shieldA, termsA := shieldTerms(s.source, appA.customProtectedTerms())
		shieldB, termsB := shieldTermsWithExtra(s.source, baseB, extraB)
		restoredA := unshieldTerms(shieldA, termsA)
		restoredB := unshieldTerms(shieldB, termsB)
		if restoredA != s.source || restoredB != s.source {
			t.Errorf("%s unshieldTerms failed round-trip: A=%q B=%q src=%q", s.id, restoredA, restoredB, s.source)
		}
		if shieldA != shieldB || !reflect.DeepEqual(termsA, termsB) {
			diffCount["shield"]++
		}

		// ④ keepsOriginal* 整段保留判定
		keepA := keepsOriginal(s.source, appA.customProtectedTerms())
		keepB := keepsOriginalWithExtra(s.source, baseB, extraB)
		if keepA != keepB {
			diffCount["keeps_original"]++
		}

		// ⑤ DeepL 合并词表
		dlA := mergeTermsWithGlossary(appA.customProtectedTerms(), mgA)
		dlB := mergeTermsWithGlossary(appB.customProtectedTerms(), mgB)
		if !reflect.DeepEqual(dlA, dlB) {
			diffCount["deepl_merge"]++
		}

		// ⑥ 坏缓存清洗 store_http.go:107（仅传 customProtectedTerms，不传术语表）
		badA := looksLikeNonTranslationWithTerms(s.source, s.source, s.targetLang, appA.customProtectedTerms())
		badB := looksLikeNonTranslationWithTerms(s.source, s.source, s.targetLang, appB.customProtectedTerms())
		if badA != badB {
			diffCount["bad_cache_purge"]++
		}

		// ⑦ 术语表匹配受 target_lang 作用域过滤，而 protected_terms 为全局
		if len(mgA) != len(mgB) {
			diffCount["glossary_match_count"]++
		}

		// 对已确认等价的局部断言（如 unshield 往返已断言；其他具体差异在下方集中断言固化现状）
		t.Logf("| %s | %s | `%s` | %s | `%s` vs `%s` | `%s` vs `%s` | `%s` vs `%s` | `%s`(%s) vs `%s`(%s) | %v vs %v | `%s` vs `%s` | %v vs %v | %d vs %d |",
			s.id, s.category, s.term, s.targetLang,
			emptyDash(bKeepA), emptyDash(bKeepB),
			emptyDash(bGlossA), emptyDash(bGlossB),
			joinOrNone(singleA), joinOrNone(singleB),
			shieldA, joinOrNone(termsA), shieldB, joinOrNone(termsB),
			keepA, keepB,
			joinOrNone(dlA), joinOrNone(dlB),
			badA, badB,
			len(mgA), len(mgB),
		)

		// 固化具体样例的当前行为断言（反映真实代码现状）
		switch s.id {
		case "brand_novara":
			if !strings.Contains(bKeepA, "Novara") || strings.Contains(bKeepB, "Novara") {
				t.Errorf("brand_novara ① batch keepRule expected A has Novara, B omits; got A=%q B=%q", bKeepA, bKeepB)
			}
			if bGlossA != "" || bGlossB != "术语：Novara=保留原文" {
				t.Errorf("brand_novara ① batch glossaryLine unexpected: A=%q B=%q", bGlossA, bGlossB)
			}
			if !reflect.DeepEqual(singleA, singleB) || len(singleA) != 1 || singleA[0] != "Novara" {
				t.Errorf("brand_novara ② single matched expected [Novara] vs [Novara], got A=%v B=%v", singleA, singleB)
			}
			if shieldA != shieldB || !reflect.DeepEqual(termsA, termsB) {
				t.Errorf("brand_novara ③ shield expected equal, got A=%q(%v) B=%q(%v)", shieldA, termsA, shieldB, termsB)
			}
		case "only_novara_lower":
			if keepA || keepB {
				t.Errorf("only_novara_lower ④ expected both false (A trie & B findExtraKeepSpans are both case-sensitive), got A=%v B=%v", keepA, keepB)
			}
			if len(mgA) != 0 || len(mgB) != 1 {
				t.Errorf("only_novara_lower ⑦ expected mgA=0 mgB=1 (glossary match is case-insensitive), got %d vs %d", len(mgA), len(mgB))
			}
		case "cache_purge_tip":
			if badA || !badB {
				t.Errorf("cache_purge_tip ⑥ expected A=false (exempted by protected_terms) and B=true (store_http ignores glossary), got A=%v B=%v", badA, badB)
			}
		case "lang_scope_ja":
			if !keepA || keepB {
				t.Errorf("lang_scope_ja ⑦ expected A=true (global) and B=false (glossary stored under zh-CN only), got A=%v B=%v", keepA, keepB)
			}
			if len(dlA) != 1 || dlA[0] != "Novara" || len(dlB) != 0 {
				t.Errorf("lang_scope_ja ⑤ expected dlA=[Novara] dlB=[], got A=%v B=%v", dlA, dlB)
			}
		case "inflection_plural":
			if len(singleA) != 0 || len(singleB) != 0 {
				t.Errorf("inflection_plural ② expected both empty (findExtraKeepSpans is exact, not inflected), got A=%v B=%v", singleA, singleB)
			}
			if len(mgB) != 1 || bGlossB != "术语：widget=保留原文" {
				t.Errorf("inflection_plural ① expected glossary to match plural 'widgets', got mgB=%+v bGlossB=%q", mgB, bGlossB)
			}
		}
	}

	t.Logf("DIFF SUMMARY across %d samples: batch_keep_rule=%d, batch_glossary_line=%d, single_matched=%d, shield=%d, keeps_original=%d, deepl_merge=%d, bad_cache_purge=%d, glossary_match_count=%d",
		len(samples),
		diffCount["batch_keep_rule"],
		diffCount["batch_glossary_line"],
		diffCount["single_matched"],
		diffCount["shield"],
		diffCount["keeps_original"],
		diffCount["deepl_merge"],
		diffCount["bad_cache_purge"],
		diffCount["glossary_match_count"],
	)

	// 实测 DeepL 请求体确实不携带 protectedTerms（仅 EncodeDeepLXML 处理占位符，deepl.go:133-143）
	cap.mu.Lock()
	cap.deeplBodies = nil
	cap.mu.Unlock()
	_, err := callDeepLSingleWithMetaTerms(context.Background(), srv.URL+"/v2/translate", "dl-key:fx", "Open Novara now.", "zh-CN", "", []string{"Novara"})
	if err != nil {
		t.Fatalf("callDeepLSingleWithMetaTerms failed: %v", err)
	}
	cap.mu.Lock()
	dlBody := ""
	if len(cap.deeplBodies) > 0 {
		dlBody = cap.deeplBodies[0]
	}
	cap.mu.Unlock()
	t.Logf("DeepL actual request body (protectedTerms=[Novara]): %s", dlBody)
	if strings.Contains(dlBody, "<x ") || strings.Contains(dlBody, "glossary") || strings.Contains(dlBody, "protected") {
		t.Errorf("unexpected term tags/fields in DeepL request body: %s", dlBody)
	}
}

func TestProtectedTermsParityGlossaryAPIAndCleaning(t *testing.T) {
	a := fixtureApp(t)
	st := a.ensureTranslationStore()
	if st == nil {
		t.Fatal("store unavailable")
	}

	// 保存 protected_terms（包含重复大小写、内部双空格、超64字节中文词）
	longCJK := strings.Repeat("中", 22) // 22 runes = 66 UTF-8 bytes > 64 byte limit in cleanProtectedTerms
	wSet := doAdminJSON(t, a, "POST", "/api/v1/settings", map[string]any{
		"protected_terms": []string{"Novara", "novara", "Visual  Studio Code", longCJK, "GlobalOnly"},
	})
	if wSet.Code != 200 {
		t.Fatalf("POST /api/v1/settings failed: %d %s", wSet.Code, wSet.Body.String())
	}
	gotSettings := a.customProtectedTerms()
	t.Logf("cleanProtectedTerms result: %v (longCJK dropped=%v)", gotSettings, !containsStr(gotSettings, longCJK))
	// cleanProtectedTerms 按字节长度 > 64 丢弃、区分大小写去重、保留内部双空格
	wantSettings := []string{"Novara", "novara", "Visual  Studio Code", "GlobalOnly"}
	if !reflect.DeepEqual(gotSettings, wantSettings) {
		t.Fatalf("cleanProtectedTerms mismatch: got %v want %v", gotSettings, wantSettings)
	}

	// 在术语表 zh-CN 加入 Novara (keep_original=true)，验证 GET /api/v1/glossary 去重会隐藏 protected_terms 中已存在的同词
	if _, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
		EN:           "Novara",
		TargetLang:   "zh-CN",
		KeepOriginal: true,
		Source:       "manual",
		Status:       "active",
		Confidence:   1.0,
	}); err != nil {
		t.Fatalf("upsert Novara failed: %v", err)
	}
	// 同时验证术语表接受 22 个中文字符（按 rune 截断上限 80）且折叠内部双空格
	wsEntry, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
		EN:           "Visual  Studio Code",
		TargetLang:   "zh-CN",
		KeepOriginal: true,
		Source:       "auto",
		Status:       "active",
		Confidence:   1.0,
	})
	if err != nil {
		t.Fatalf("upsert whitespace entry failed: %v", err)
	}
	cjkEntry, err := st.UpsertGlossaryEntry(store.GlossaryUpsert{
		EN:           longCJK,
		TargetLang:   "zh-CN",
		KeepOriginal: true,
		Source:       "manual",
		Status:       "active",
		Confidence:   1.0,
	})
	if err != nil {
		t.Fatalf("upsert longCJK entry failed: %v", err)
	}
	t.Logf("glossary saved EN: ws=%q, cjkLen=%d", wsEntry.EN, len([]rune(cjkEntry.EN)))
	if wsEntry.EN != "Visual Studio Code" {
		t.Errorf("expected glossary to collapse whitespace, got %q", wsEntry.EN)
	}

	fetchPT := func(query string) []string {
		w := doAdminJSON(t, a, "GET", "/api/v1/glossary"+query, nil)
		if w.Code != 200 {
			t.Fatalf("GET /api/v1/glossary%s failed: %d %s", query, w.Code, w.Body.String())
		}
		var body struct {
			ProtectedTerms []string `json:"protected_terms"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode failed: %v", err)
		}
		return body.ProtectedTerms
	}

	ptZh := fetchPT("?target_lang=zh-CN")
	ptZhManual := fetchPT("?target_lang=zh-CN&source=manual")
	ptZhQ := fetchPT("?target_lang=zh-CN&q=GlobalOnly")
	ptJa := fetchPT("?target_lang=ja")
	t.Logf("GET /api/v1/glossary protected_terms: zh-CN=%v | zh-CN&source=manual=%v | zh-CN&q=GlobalOnly=%v | ja=%v",
		ptZh, ptZhManual, ptZhQ, ptJa)

	// zh-CN 下 Novara 和 novara 都被 NormalizeGlossaryTerm 去重移除；但 ja 和带 q 过滤的响应会重新包含它们。
	if containsStr(ptZh, "Novara") || containsStr(ptZh, "novara") {
		t.Errorf("expected zh-CN dedup to strip both Novara and novara, got %v", ptZh)
	}
	if !containsStr(ptZhQ, "Novara") || !containsStr(ptZhQ, "novara") {
		t.Errorf("expected q-filtered response to still include Novara/novara, got %v", ptZhQ)
	}
	if !containsStr(ptJa, "Novara") || !containsStr(ptJa, "novara") {
		t.Errorf("expected ja response to still include Novara/novara, got %v", ptJa)
	}
}

func emptyDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}

func containsStr(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}
