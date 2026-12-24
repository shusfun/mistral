package app

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode"

	"github.com/shusfun/mistral/internal/store"
)

// Term placeholders share the __QYn__ form so the model treats them like inline-markup placeholders;
// the high numbers keep them apart from the ones the extension sends.
const termTokenBase = 9000

// A segment with more placeholders than this is translated without term protection:
// small models start dropping placeholders, and every drop costs a piecewise retry.
const maxProtectedPlaceholders = 12

var (
	termTokenRe = regexp.MustCompile(`^__QY9\d{3}__$`)
	// Shapes that are code or product identifiers rather than prose: a.b / a::b paths and domains, calls(),
	// snake_case, camelCase, PascalCase with an inner capital, --flags, and "Some Thing API" names.
	identifierRe = regexp.MustCompile(strings.Join([]string{
		`[A-Za-z_][A-Za-z0-9_]*(?:(?:\.|::)[A-Za-z_][A-Za-z0-9_]*)+(?:\(\))?`,
		`[A-Za-z_][A-Za-z0-9_]*\(\)`,
		`[A-Za-z0-9]+_[A-Za-z0-9_]*`,
		`_+[A-Za-z0-9][A-Za-z0-9_]*`,
		`[a-z]+[0-9]*[A-Z][A-Za-z0-9]*`,
		`[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*`,
		`--[a-z][a-z0-9-]*`,
		`(?:[A-Z][A-Za-z0-9.]*\s){1,4}APIs?`,
	}, "|"))
	apiNameLeadRe = regexp.MustCompile(`^(?:(?:The|A|An|This|That|These|Those|Using|Use|See|With|For|In|On|To|From|New|Each|Every|Any|Some|Other|Its|Their|Your|Our)\s)+`)

	termMatcherMu    sync.Mutex
	termMatcherKey   string
	termMatcherValue *regexp.Regexp
)

type termSpan struct{ start, end int }

func isWordByte(b byte) bool {
	return b == '_' || b >= '0' && b <= '9' || b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= 0x80
}

func cleanProtectedTerms(terms []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(terms))
	for _, t := range terms {
		t = strings.TrimSpace(t)
		if t == "" || len(t) > 64 || strings.ContainsAny(t, "\r\n") || seen[t] {
			continue
		}
		seen[t] = true
		out = append(out, t)
		if len(out) == 500 {
			break
		}
	}
	return out
}

func termListMatcher(custom []string) *regexp.Regexp {
	var builtIn []string
	if r, err := LoadTranslationRules(); err == nil {
		builtIn = r.ProtectedTerms
	}
	all := cleanProtectedTerms(append(append([]string{}, builtIn...), custom...))
	if len(all) == 0 {
		return nil
	}
	// Longest first, so "Service Worker API" wins over "Service Worker".
	sort.SliceStable(all, func(i, j int) bool { return len(all[i]) > len(all[j]) })
	key := strings.Join(all, "\n")
	termMatcherMu.Lock()
	defer termMatcherMu.Unlock()
	if key != termMatcherKey {
		quoted := make([]string, len(all))
		for i, t := range all {
			quoted[i] = regexp.QuoteMeta(t)
		}
		termMatcherKey = key
		termMatcherValue = regexp.MustCompile(strings.Join(quoted, "|"))
	}
	return termMatcherValue
}

// protectedSpans finds terms and identifiers in the prose between placeholders.
func protectedSpans(source string, custom []string) (spans []termSpan, placeholders int) {
	var pieces []termSpan
	pos := 0
	if _, err := LoadTranslationRules(); err == nil && placeholderRe != nil {
		for _, loc := range placeholderRe.FindAllStringIndex(source, -1) {
			pieces = append(pieces, termSpan{pos, loc[0]})
			pos = loc[1]
			placeholders++
		}
	}
	pieces = append(pieces, termSpan{pos, len(source)})

	list := termListMatcher(custom)
	for _, piece := range pieces {
		text := source[piece.start:piece.end]
		bounded := func(start, end int) bool {
			return (start == piece.start || !isWordByte(source[start-1])) && (end == piece.end || !isWordByte(source[end]))
		}
		var found []termSpan
		if list != nil {
			for _, loc := range list.FindAllStringIndex(text, -1) {
				if bounded(piece.start+loc[0], piece.start+loc[1]) {
					found = append(found, termSpan{piece.start + loc[0], piece.start + loc[1]})
				}
			}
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
		sort.Slice(found, func(i, j int) bool {
			if found[i].start != found[j].start {
				return found[i].start < found[j].start
			}
			return found[i].end > found[j].end
		})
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
	spans, _ := protectedSpans(source, custom)
	if len(spans) == 0 {
		return false
	}
	pos := 0
	rest := func(text string) bool {
		if _, err := LoadTranslationRules(); err == nil && placeholderRe != nil {
			text = placeholderRe.ReplaceAllString(text, "")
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
	spans, placeholders := protectedSpans(source, custom)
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
	list := termListMatcher(custom)
	if list == nil || source == "" {
		return nil
	}
	var pieces []termSpan
	pos := 0
	if _, err := LoadTranslationRules(); err == nil && placeholderRe != nil {
		for _, loc := range placeholderRe.FindAllStringIndex(source, -1) {
			pieces = append(pieces, termSpan{pos, loc[0]})
			pos = loc[1]
		}
	}
	pieces = append(pieces, termSpan{pos, len(source)})
	seen := make(map[string]bool)
	var out []string
	for _, piece := range pieces {
		text := source[piece.start:piece.end]
		for _, loc := range list.FindAllStringIndex(text, -1) {
			start, end := piece.start+loc[0], piece.start+loc[1]
			bounded := (start == piece.start || !isWordByte(source[start-1])) && (end == piece.end || !isWordByte(source[end]))
			if !bounded {
				continue
			}
			term := source[start:end]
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
