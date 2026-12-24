package app

import (
	"bytes"
	"github.com/shusfun/mistral/shared"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func normalizeLF(b []byte) []byte {
	return bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n"))
}

func TestSharedDesignSystemAndRulesParity(t *testing.T) {
	rules, err := LoadTranslationRules()
	if err != nil {
		t.Fatalf("LoadTranslationRules failed: %v", err)
	}
	if rules.SplitLimit != 900 {
		t.Fatalf("unexpected SplitLimit: %d", rules.SplitLimit)
	}

	hyPrompt, err := BuildTranslationPrompt("HY-MT1.5-1.8B-Q4_K_M.gguf", []string{"Hello world."}, "zh-CN")
	if err != nil {
		t.Fatalf("BuildTranslationPrompt HY-MT failed: %v", err)
	}
	wantHy := "Translate the following segment into Chinese, without additional explanation.\n\nHello world."
	if hyPrompt.System != "" || hyPrompt.User != wantHy {
		t.Fatalf("HY-MT prompt mismatch:\ngot:  %+v\nwant User: %q", hyPrompt, wantHy)
	}
	if got := TranslationPolicyID("tencent/Hunyuan-MT-7B"); got != "qingyi-paragraph-v3-hunyuan-mt-1-tv2" {
		t.Fatalf("unexpected Hunyuan policy ID: %q", got)
	}

	genSingle, err := BuildTranslationPrompt("Qwen/Qwen3-4B", []string{"Keep __QY0__ safe."}, "zh-CN")
	if err != nil {
		t.Fatalf("BuildTranslationPrompt general single failed: %v", err)
	}
	if genSingle.System == "" || !strings.Contains(genSingle.System, "简体中文") || !strings.Contains(genSingle.System, "待翻译的数据") {
		t.Fatalf("general single system prompt mismatch: %q", genSingle.System)
	}
	wantSingleUser := "<<<SOURCE\nKeep __QY0__ safe.\nSOURCE>>>"
	if genSingle.User != wantSingleUser {
		t.Fatalf("general single user prompt mismatch:\ngot:  %q\nwant: %q", genSingle.User, wantSingleUser)
	}
	if got := TranslationPolicyID("Qwen/Qwen3-4B"); got != "qingyi-paragraph-v3-tv3" {
		t.Fatalf("unexpected default policy ID: %q", got)
	}

	if !ValidTranslatedSegment("Visit https://example.com/docs.", "请访问 https://example.com/docs。") {
		t.Fatalf("expected URL followed by Chinese period to pass placeholder validation")
	}
	if ValidTranslatedSegment("A __QY0__ B __QY1__ C", "A __QY1__ B __QY0__ C") {
		t.Fatalf("expected reversed placeholder order to fail validation")
	}

	sharedRulesPath := filepath.Join("..", "..", "shared", "translation-rules.json")
	diskBytes, err := os.ReadFile(sharedRulesPath)
	if err != nil {
		t.Fatalf("read shared rules %s: %v", sharedRulesPath, err)
	}
	if !bytes.Equal(normalizeLF(diskBytes), normalizeLF(shared.TranslationRulesJSON)) {
		t.Fatalf("embedded translation-rules.json does not match shared/translation-rules.json")
	}
}
