package app

import (
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/shusfun/mistral/internal/store"
)

// protectedSpans finds terms and identifiers in the prose between placeholders.
func protectedSpans(source string, custom []string) (spans []termSpan, placeholders int) {
	base, extra := splitTermMatcher(custom)
	return protectedSpansWithExtra(source, base, extra)
}

func protectedSpansWithExtra(source string, base *termMatcher, extraKeep []string) (spans []termSpan, placeholders int) {
	var pieceBuf [4]termSpan
	pieces := pieceBuf[:0]
	pos := 0
	if hasPossiblePlaceholder(source) {
		if _, err := LoadTranslationRules(); err == nil && placeholderRe != nil {
			for _, loc := range placeholderRe.FindAllStringIndex(source, -1) {
				pieces = append(pieces, termSpan{pos, loc[0]})
				pos = loc[1]
				placeholders++
			}
		}
	}
	pieces = append(pieces, termSpan{pos, len(source)})

	var foundBuf [16]termSpan
	for _, piece := range pieces {
		text := source[piece.start:piece.end]
		bounded := func(start, end int) bool {
			return (start == piece.start || !isWordByte(source[start-1])) && (end == piece.end || !isWordByte(source[end]))
		}
		found := foundBuf[:0]
		if base != nil {
			found = base.findAll(text, piece.start, found)
		}
		if len(extraKeep) > 0 {
			found = findExtraKeepSpans(text, piece.start, extraKeep, found)
		}
		for _, loc := range identifierRe.FindAllStringIndex(text, -1) {
			start, end := piece.start+loc[0], piece.start+loc[1]
			match := source[start:end]
			if strings.HasSuffix(match, "API") || strings.HasSuffix(match, "APIs") {
				start += len(apiNameLeadRe.FindString(match))
				if !strings.Contains(source[start:end], " ") {
					continue
				}
			} else if strings.Contains(match, ".") && !strings.Contains(match, "::") {
				// "e.g" and "U.S" are prose; a real path or domain has a part of three letters or more.
				parts := strings.Split(strings.TrimSuffix(match, "()"), ".")
				if len(parts[0]) < 3 && len(parts[len(parts)-1]) < 3 {
					continue
				}
			}
			if bounded(start, end) {
				found = append(found, termSpan{start, end})
			}
		}
		if len(found) > 1 {
			sort.Slice(found, func(i, j int) bool {
				if found[i].start != found[j].start {
					return found[i].start < found[j].start
				}
				return found[i].end > found[j].end
			})
		}
		last := piece.start
		first := len(spans)
		for _, f := range found {
			if f.start < last {
				continue
			}
			// "GitHub API" is one name: neighbours a single space apart share a placeholder.
			if n := len(spans); n > first && f.start == spans[n-1].end+1 && source[spans[n-1].end] == ' ' {
				spans[n-1].end = f.end
			} else {
				spans = append(spans, f)
			}
			last = f.end
		}
	}
	return spans, placeholders
}

// keepsOriginal reports that a segment is nothing but terms, identifiers, placeholders, digits and punctuation,
// so it is returned as written without asking a model.
func keepsOriginal(source string, custom []string) bool {
	base, extra := splitTermMatcher(custom)
	return keepsOriginalWithExtra(source, base, extra)
}

func keepsOriginalWithExtra(source string, base *termMatcher, extraKeep []string) bool {
	spans, _ := protectedSpansWithExtra(source, base, extraKeep)
	if len(spans) == 0 {
		return false
	}
	checkPH := hasPossiblePlaceholder(source)
	pos := 0
	rest := func(text string) bool {
		if checkPH && hasPossiblePlaceholder(text) {
			if _, err := LoadTranslationRules(); err == nil && placeholderRe != nil {
				text = placeholderRe.ReplaceAllString(text, "")
			}
		}
		return strings.IndexFunc(text, unicode.IsLetter) >= 0
	}
	for _, s := range spans {
		if rest(source[pos:s.start]) {
			return false
		}
		pos = s.end
	}
	return !rest(source[pos:])
}

// shieldTerms swaps terms for placeholders before a model sees the text; unshieldTerms puts them back.
func shieldTerms(source string, custom []string) (string, []string) {
	base, extra := splitTermMatcher(custom)
	return shieldTermsWithExtra(source, base, extra)
}

func shieldTermsWithExtra(source string, base *termMatcher, extraKeep []string) (string, []string) {
	spans, placeholders := protectedSpansWithExtra(source, base, extraKeep)
	if len(spans) == 0 || placeholders+len(spans) > maxProtectedPlaceholders {
		return source, nil
	}
	var b strings.Builder
	terms := make([]string, len(spans))
	pos := 0
	for i, s := range spans {
		b.WriteString(source[pos:s.start])
		b.WriteString("__QY" + strconv.Itoa(termTokenBase+i) + "__")
		terms[i] = source[s.start:s.end]
		pos = s.end
	}
	b.WriteString(source[pos:])
	return b.String(), terms
}

func unshieldTerms(text string, terms []string) string {
	for i, term := range terms {
		text = strings.ReplaceAll(text, "__QY"+strconv.Itoa(termTokenBase+i)+"__", term)
	}
	return text
}

func matchedProtectedTerms(source string, custom []string) []string {
	base, extra := splitTermMatcher(custom)
	return matchedProtectedTermsWithExtra(source, base, extra)
}

func matchedProtectedTermsWithExtra(source string, base *termMatcher, extraKeep []string) []string {
	if (base == nil || !base.hasTerms) && len(extraKeep) == 0 || source == "" {
		return nil
	}
	var pieceBuf [4]termSpan
	pieces := pieceBuf[:0]
	pos := 0
	if hasPossiblePlaceholder(source) {
		if _, err := LoadTranslationRules(); err == nil && placeholderRe != nil {
			for _, loc := range placeholderRe.FindAllStringIndex(source, -1) {
				pieces = append(pieces, termSpan{pos, loc[0]})
				pos = loc[1]
			}
		}
	}
	pieces = append(pieces, termSpan{pos, len(source)})
	var seen map[string]bool
	var out []string
	var foundBuf [16]termSpan
	for _, piece := range pieces {
		text := source[piece.start:piece.end]
		found := foundBuf[:0]
		if base != nil {
			found = base.findAll(text, piece.start, found)
		}
		if len(extraKeep) > 0 {
			found = findExtraKeepSpans(text, piece.start, extraKeep, found)
		}
		if len(found) > 1 {
			sort.Slice(found, func(i, j int) bool {
				if found[i].start != found[j].start {
					return found[i].start < found[j].start
				}
				return found[i].end > found[j].end
			})
		}
		last := piece.start
		for _, f := range found {
			if f.start < last {
				continue
			}
			last = f.end
			term := source[f.start:f.end]
			if seen == nil {
				seen = make(map[string]bool, len(found))
			}
			if !seen[term] {
				seen[term] = true
				out = append(out, term)
			}
		}
	}
	return out
}

func mergeTermsWithGlossary(custom []string, matchedGlossary []store.GlossaryEntry) []string {
	if len(matchedGlossary) == 0 {
		return custom
	}
	var extra []string
	for _, e := range matchedGlossary {
		if e.KeepOriginal {
			if t := strings.TrimSpace(e.EN); t != "" {
				extra = append(extra, t)
			}
		}
	}
	if len(extra) == 0 {
		return custom
	}
	out := make([]string, 0, len(custom)+len(extra))
	seen := make(map[string]struct{}, len(custom)+len(extra))
	for _, t := range custom {
		tr := strings.TrimSpace(t)
		if tr == "" {
			continue
		}
		if _, ok := seen[tr]; ok {
			continue
		}
		seen[tr] = struct{}{}
		out = append(out, tr)
	}
	for _, t := range extra {
		if _, ok := seen[t]; ok {
			continue
		}
		seen[t] = struct{}{}
		out = append(out, t)
	}
	return out
}

func (a *App) customProtectedTerms() []string {
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	return root.config.ProtectedTerms
}
