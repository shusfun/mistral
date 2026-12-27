package app

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"sort"
	"strings"

	"github.com/shusfun/mistral/internal/store"
)

func (a *App) invalidateGlossaryCache() {
	root := a.root()
	root.glossaryMu.Lock()
	root.glossaryByLang = nil
	root.glossaryMu.Unlock()
}

func (a *App) glossaryIndexForLang(targetLang string) *glossaryLangIndex {
	root := a.root()
	lang := store.NormalizeTargetLang(targetLang)
	root.glossaryMu.Lock()
	if root.glossaryByLang != nil {
		if idx, ok := root.glossaryByLang[lang]; ok {
			root.glossaryMu.Unlock()
			return idx
		}
	}
	root.glossaryMu.Unlock()

	st := root.ensureTranslationStore()
	if st == nil {
		return nil
	}
	entries, err := st.LoadActiveGlossary(lang)
	if err != nil {
		return nil
	}
	idx := buildGlossaryLangIndex(entries)
	root.glossaryMu.Lock()
	if root.glossaryByLang == nil {
		root.glossaryByLang = make(map[string]*glossaryLangIndex)
	}
	root.glossaryByLang[lang] = idx
	root.glossaryMu.Unlock()
	return idx
}

func (a *App) matchGlossary(targetLang, source string) []store.GlossaryEntry {
	if strings.TrimSpace(source) == "" {
		return nil
	}
	idx := a.glossaryIndexForLang(targetLang)
	if idx == nil {
		return nil
	}
	return idx.match(source)
}

// glossaryScopeDigest returns "-g<12hex>" for non-empty matches, or "" when no terms matched.
// Uses "-" (not ":") so store.ParseScopeRouteAndModel continues parsing cloud:<id>:<model>:<policy> cleanly.
func glossaryScopeDigest(matches []store.GlossaryEntry) string {
	if len(matches) == 0 {
		return ""
	}
	sorted := make([]store.GlossaryEntry, len(matches))
	copy(sorted, matches)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].ENNorm < sorted[j].ENNorm
	})
	h := sha256.New()
	for _, m := range sorted {
		h.Write([]byte(m.ENNorm))
		h.Write([]byte{0})
		if m.KeepOriginal {
			h.Write([]byte("1"))
		} else {
			h.Write([]byte("0"))
		}
		h.Write([]byte{0})
		h.Write([]byte(m.Translation))
		h.Write([]byte{'\n'})
	}
	return "-g" + hex.EncodeToString(h.Sum(nil))[:12]
}

func glossaryScopeWithMatches(baseScope string, matches []store.GlossaryEntry) string {
	if baseScope == "" || len(matches) == 0 {
		return baseScope
	}
	return baseScope + glossaryScopeDigest(matches)
}

func itemScopesWithGlossarySuffix(baseScopes []string, suffix string) []string {
	if suffix == "" || len(baseScopes) == 0 {
		return baseScopes
	}
	out := make([]string, len(baseScopes))
	for i, sc := range baseScopes {
		if strings.HasPrefix(sc, "cloud:") && !strings.HasSuffix(sc, ":deepl") {
			out[i] = sc + suffix
		} else {
			out[i] = sc
		}
	}
	return out
}

func formatGlossaryPromptLine(matches []store.GlossaryEntry) string {
	if len(matches) == 0 {
		return ""
	}
	parts := make([]string, 0, len(matches))
	for _, m := range matches {
		if m.KeepOriginal {
			parts = append(parts, m.EN+"=保留原文")
		} else if strings.TrimSpace(m.Translation) != "" {
			parts = append(parts, m.EN+"="+m.Translation)
		}
	}
	if len(parts) == 0 {
		return ""
	}
	return "术语：" + strings.Join(parts, "；")
}

// BuildCloudTranslationPrompt builds structured system+user prompts for cloud LLM channels.
// Supports both single-segment and batch (multiple sources) translation for H3 reuse.
func BuildCloudTranslationPrompt(model string, sources []string, targetLang string, matchedProtected []string, matchedGlossary []store.GlossaryEntry, strictRetry bool) (TranslationPrompt, error) {
	if len(sources) == 0 {
		return TranslationPrompt{}, errors.New("empty_source")
	}
	hasContent := false
	hasIdent := false
	for _, s := range sources {
		if strings.TrimSpace(s) != "" {
			hasContent = true
		}
		if identifierRe.MatchString(s) {
			hasIdent = true
		}
	}
	if !hasContent {
		return TranslationPrompt{}, errors.New("empty_source")
	}

	var opts PromptOptions
	opts.StrictRetry = strictRetry
	if len(matchedProtected) > 0 {
		opts.KeepRule = "保留代码、标识符、路径、网址及占位符原文，以及下列术语原文：" + strings.Join(matchedProtected, "、") + "。"
	} else if hasIdent {
		opts.KeepRule = "保留代码、标识符、路径、网址及占位符原文。"
	}
	if gLine := formatGlossaryPromptLine(matchedGlossary); gLine != "" {
		opts.ExtraLines = append(opts.ExtraLines, gLine)
	}
	return BuildTranslationPromptWithOptions(model, sources, targetLang, opts)
}

// countGlossaryMisses checks whether any matched active non-keep_original glossary term
// translation is absent from the cloud output. Never triggers retries.
func countGlossaryMisses(translated string, matches []store.GlossaryEntry) int {
	missed := 0
	for _, m := range matches {
		if m.KeepOriginal {
			continue
		}
		target := strings.TrimSpace(m.Translation)
		if target == "" {
			continue
		}
		if !strings.Contains(translated, target) {
			missed++
		}
	}
	return missed
}
