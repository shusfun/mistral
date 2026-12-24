package app

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"sort"
	"strings"

	"github.com/shusfun/mistral/internal/store"
)

type glossaryCompiledEntry struct {
	entry     store.GlossaryEntry
	tokens    []string
	lastToken string
}

type glossaryLangIndex struct {
	// Ordered longest phrase first, then longest lastToken length.
	entries   []glossaryCompiledEntry
	byFirst   map[string][]int
	maxTokens int
}

type wordSpan struct {
	start int
	end   int
	lower string
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isASCIIDigit(b byte) bool {
	return b >= '0' && b <= '9'
}

func isASCIIAlphaNum(b byte) bool {
	return isASCIIAlpha(b) || isASCIIDigit(b)
}

func tokenizeWords(text string) []wordSpan {
	var out []wordSpan
	n := len(text)
	i := 0
	for i < n {
		// Allow tokens starting with ASCII letter, OR digit followed by ASCII letter (e.g. 2FA, 3D).
		if !isASCIIAlpha(text[i]) && !(isASCIIDigit(text[i]) && i+1 < n && (isASCIIAlpha(text[i+1]) || (i+2 < n && isASCIIDigit(text[i+1]) && isASCIIAlpha(text[i+2])))) {
			// Skip full UTF-8 rune safely.
			for i < n && text[i] >= 0x80 && (text[i]&0xC0) == 0x80 {
				i++
			}
			i++
			continue
		}
		start := i
		hasAlpha := isASCIIAlpha(text[i])
		for i < n {
			b := text[i]
			if isASCIIAlpha(b) {
				hasAlpha = true
				i++
				continue
			}
			if isASCIIDigit(b) || b == '\'' || b == '-' {
				i++
				continue
			}
			// Internal '.', '/', '_' inside technical tokens like Node.js, Next.js, ASP.NET, CI/CD, foo_bar.
			if (b == '.' || b == '/' || b == '_') && i+1 < n && isASCIIAlphaNum(text[i+1]) {
				i++
				continue
			}
			break
		}
		// Include trailing language suffixes like C++, C#.
		if hasAlpha && i < n {
			if text[i] == '+' && i+1 < n && text[i+1] == '+' {
				i += 2
			} else if text[i] == '#' {
				i++
			}
		}
		// Reject tokens glued directly to surrounding ASCII word chars.
		prevWord := start > 0 && (text[start-1] == '_' || isASCIIAlphaNum(text[start-1]))
		nextWord := i < n && (text[i] == '_' || isASCIIAlphaNum(text[i]))
		if prevWord || nextWord || !hasAlpha {
			continue
		}
		// Trim trailing hyphens/apostrophes/underscores.
		end := i
		for end > start && (text[end-1] == '-' || text[end-1] == '\'' || text[end-1] == '_') {
			end--
		}
		if end <= start {
			continue
		}
		out = append(out, wordSpan{
			start: start,
			end:   end,
			lower: strings.ToLower(text[start:end]),
		})
	}
	return out
}

func isVowel(b byte) bool {
	return b == 'a' || b == 'e' || b == 'i' || b == 'o' || b == 'u'
}

// matchEnglishInflection checks whether word matches base with case-insensitive exact match
// or simple English inflection (plural -s/-es/-ies, verb -ing/-ed including silent-e drop and doubled consonant).
func matchEnglishInflection(base, word string) bool {
	if base == word {
		return true
	}
	bl := len(base)
	wl := len(word)
	if bl < 2 || wl <= bl {
		return false
	}
	// If base contains non-alpha (e.g. hyphenated), only match exact or simple +s.
	for i := 0; i < bl; i++ {
		if base[i] < 'a' || base[i] > 'z' {
			return word == base+"s"
		}
	}
	// Plural: +s
	if wl == bl+1 && strings.HasPrefix(word, base) && word[bl] == 's' {
		return true
	}
	// Plural: +es
	if wl == bl+2 && strings.HasPrefix(word, base) && strings.HasSuffix(word, "es") {
		last := base[bl-1]
		if last == 's' || last == 'x' || last == 'z' || last == 'o' ||
			strings.HasSuffix(base, "ch") || strings.HasSuffix(base, "sh") {
			return true
		}
	}
	// Plural: consonant + y -> ies
	if base[bl-1] == 'y' && bl >= 3 && !isVowel(base[bl-2]) {
		stem := base[:bl-1]
		if word == stem+"ies" || word == stem+"ied" {
			return true
		}
	}
	// Verb -ed / -d
	if strings.HasSuffix(word, "ed") {
		if word == base+"ed" {
			return true
		}
		if base[bl-1] == 'e' && word == base+"d" {
			return true
		}
		// Doubled final consonant: stop -> stopped, plan -> planned
		if bl >= 3 && !isVowel(base[bl-1]) && isVowel(base[bl-2]) && !isVowel(base[bl-3]) &&
			word == base+string(base[bl-1])+"ed" {
			return true
		}
	}
	// Verb -ing
	if strings.HasSuffix(word, "ing") {
		if word == base+"ing" {
			return true
		}
		// Silent-e drop: route -> routing, cache -> caching
		if base[bl-1] == 'e' && bl >= 3 && word == base[:bl-1]+"ing" {
			return true
		}
		// Doubled final consonant: run -> running, stop -> stopping
		if bl >= 3 && !isVowel(base[bl-1]) && isVowel(base[bl-2]) && !isVowel(base[bl-3]) &&
			word == base+string(base[bl-1])+"ing" {
			return true
		}
	}
	return false
}

func buildGlossaryLangIndex(entries []store.GlossaryEntry) *glossaryLangIndex {
	compiled := make([]glossaryCompiledEntry, 0, len(entries))
	maxTokens := 1
	for _, e := range entries {
		if e.Status != "active" {
			continue
		}
		norm := store.NormalizeGlossaryTerm(e.EN)
		if norm == "" {
			continue
		}
		toks := strings.Fields(norm)
		if len(toks) == 0 {
			continue
		}
		if len(toks) > maxTokens {
			maxTokens = len(toks)
		}
		e.ENNorm = norm
		compiled = append(compiled, glossaryCompiledEntry{
			entry:     e,
			tokens:    toks,
			lastToken: toks[len(toks)-1],
		})
	}
	// Longest phrase first (token count desc, then char len desc, then id asc).
	sort.SliceStable(compiled, func(i, j int) bool {
		if len(compiled[i].tokens) != len(compiled[j].tokens) {
			return len(compiled[i].tokens) > len(compiled[j].tokens)
		}
		if len(compiled[i].entry.ENNorm) != len(compiled[j].entry.ENNorm) {
			return len(compiled[i].entry.ENNorm) > len(compiled[j].entry.ENNorm)
		}
		return compiled[i].entry.ID < compiled[j].entry.ID
	})
	return &glossaryLangIndex{
		entries:   compiled,
		maxTokens: maxTokens,
	}
}

func (idx *glossaryLangIndex) match(source string) []store.GlossaryEntry {
	if idx == nil || len(idx.entries) == 0 || source == "" {
		return nil
	}
	words := tokenizeWords(source)
	if len(words) == 0 {
		return nil
	}
	used := make([]bool, len(words))
	seen := make(map[string]bool)
	var out []store.GlossaryEntry

	for _, ce := range idx.entries {
		tLen := len(ce.tokens)
		if tLen > len(words) {
			continue
		}
		matchedThis := false
		for pos := 0; pos+tLen <= len(words); pos++ {
			overlap := false
			for k := 0; k < tLen; k++ {
				if used[pos+k] {
					overlap = true
					break
				}
			}
			if overlap {
				continue
			}
			ok := true
			for k := 0; k < tLen-1; k++ {
				if words[pos+k].lower != ce.tokens[k] {
					ok = false
					break
				}
			}
			if ok {
				// Last token allows simple English inflection (plural / -ing / -ed).
				if !matchEnglishInflection(ce.lastToken, words[pos+tLen-1].lower) {
					ok = false
				}
			}
			if ok {
				for k := 0; k < tLen; k++ {
					// Ensure multi-word phrase tokens are only separated by whitespace/light punctuation (no sentence break).
					if k > 0 {
						gap := source[words[pos+k-1].end:words[pos+k].start]
						if strings.ContainsAny(gap, ".,;:!?()[]{}\n\r") {
							ok = false
							break
						}
					}
				}
			}
			if !ok {
				continue
			}
			for k := 0; k < tLen; k++ {
				used[pos+k] = true
			}
			matchedThis = true
		}
		if matchedThis && !seen[ce.entry.ENNorm] {
			seen[ce.entry.ENNorm] = true
			out = append(out, ce.entry)
		}
	}
	return out
}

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
