package desktop

import (
	"strings"
	"testing"
)

func TestParseImagePreview(t *testing.T) {
	const translated = `{"src":"data:image/png;base64,aA==","view":"translated","theme":"dark","overlays":[{"box":[0.1,0.2,0.7,0.8],"text":"translation","sourceLines":3,"lines":[{"box":[0.1,0.2,0.7,0.35],"quad":[[0.1,0.2],[0.7,0.2],[0.7,0.35],[0.1,0.35]],"angle":0.05}]}]}`
	snapshot, err := parseImagePreview(translated)
	if err != nil || snapshot.View != "translated" || snapshot.Theme != "dark" || snapshot.Overlays[0].SourceLines != 3 || len(snapshot.Overlays[0].Lines) != 1 || snapshot.Overlays[0].Lines[0].Quad == nil {
		t.Fatalf("valid translated preview: %v", err)
	}
	snapshot, err = parseImagePreview(`{"src":"data:image/png;base64,aA==","view":"translated"}`)
	if err != nil || snapshot.View != "original" || snapshot.Overlays == nil || snapshot.Theme != "system" {
		t.Fatalf("valid original preview: %v", err)
	}
	for _, invalid := range []string{
		strings.Replace(translated, "data:image/png;base64,aA==", "https://example.invalid/image.png", 1),
		strings.Replace(translated, "0.7", "1.1", 1),
		strings.Replace(translated, "0.7", "0.1", 1),
		strings.Replace(translated, `"sourceLines":3`, `"sourceLines":0`, 1),
		strings.Replace(translated, `[0.1,0.2,0.7,0.35]`, `[0.8,0.2,0.7,0.35]`, 1),
		strings.Replace(translated, `[0.1,0.2]`, `[1.2,0.2]`, 1),
		strings.Repeat("x", maxPreviewPayload+1),
	} {
		if _, err := parseImagePreview(invalid); err == nil {
			t.Fatal("accepted an invalid preview snapshot")
		}
	}
}

func TestParseImagePreviewLangFields(t *testing.T) {
	base := func(extra string) string {
		return `{"src":"data:image/png;base64,aA==","view":"original"` + extra + `}`
	}

	snapshot, err := parseImagePreview(base(`,"source_lang":"en-US","target_lang":"zh-CN"`))
	if err != nil {
		t.Fatalf("unexpected error for valid lang fields: %v", err)
	}
	if snapshot.SourceLang != "en-US" || snapshot.TargetLang != "zh-CN" {
		t.Fatalf("expected valid lang fields preserved, got source=%q target=%q", snapshot.SourceLang, snapshot.TargetLang)
	}

	maxValid := strings.Repeat("a", 16)
	snapshot, err = parseImagePreview(base(`,"source_lang":"` + maxValid + `","target_lang":"ja"`))
	if err != nil {
		t.Fatalf("unexpected error for 16-byte lang field: %v", err)
	}
	if snapshot.SourceLang != maxValid || snapshot.TargetLang != "ja" {
		t.Fatalf("expected 16-byte lang field preserved, got source=%q target=%q", snapshot.SourceLang, snapshot.TargetLang)
	}

	for _, tc := range []struct {
		name   string
		source string
		target string
	}{
		{"space", "zh CN", "en"},
		{"too_long", strings.Repeat("a", 17), "zh-CN"},
		{"special_char", "en;x", "zh_CN"},
		{"non_ascii", "中文", "日本語"},
	} {
		snapshot, err := parseImagePreview(base(`,"source_lang":"` + tc.source + `","target_lang":"` + tc.target + `"`))
		if err != nil {
			t.Fatalf("%s: expected invalid lang fields to be dropped without error, got %v", tc.name, err)
		}
		if tc.name == "space" || tc.name == "too_long" {
			if snapshot.SourceLang != "" {
				t.Fatalf("%s: expected invalid source_lang cleared, got %q", tc.name, snapshot.SourceLang)
			}
			if snapshot.TargetLang != tc.target {
				t.Fatalf("%s: expected valid target_lang kept (%q), got %q", tc.name, tc.target, snapshot.TargetLang)
			}
		} else if snapshot.SourceLang != "" || snapshot.TargetLang != "" {
			t.Fatalf("%s: expected both invalid lang fields cleared, got source=%q target=%q", tc.name, snapshot.SourceLang, snapshot.TargetLang)
		}
	}
}
