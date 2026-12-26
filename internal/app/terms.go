package app

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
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

	staticTermBuildMu sync.Mutex
	staticTermMatcher atomic.Pointer[staticTermEntry]
)

type termSpan struct{ start, end int }

// termTrieNode stores transitions for an immutable byte-level Trie.
// Child index 0 means "no transition" because root is always at index 0.
type termTrieNode struct {
	ascii  [128]int32
	ext    map[byte]int32
	isTerm bool
}

// termMatcher is an immutable, lock-free multi-pattern whole-word matcher.
type termMatcher struct {
	nodes         []termTrieNode
	firstASCII    [128]bool
	firstNonASCII [128]bool
	hasTerms      bool
}

type staticTermEntry struct {
	builtInCount int
	custom       []string
	matcher      *termMatcher
}

func isWordByte(b byte) bool {
	return b == '_' || b >= '0' && b <= '9' || b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= 0x80
}

func hasPossiblePlaceholder(s string) bool {
	return strings.Contains(s, "__QY") || strings.Contains(s, "http") || strings.ContainsAny(s, "{}$%")
}

func cleanProtectedTerms(terms []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(terms))
	for _, t := range terms {
		t = strings.TrimSpace(t)
		if t == "" || len(t) > maxProtectedTermBytes || strings.ContainsAny(t, "\r\n") || seen[t] {
			continue
		}
		seen[t] = true
		out = append(out, t)
		if len(out) == maxProtectedTerms {
			break
		}
	}
	return out
}

func buildTermMatcher(terms []string) *termMatcher {
	if len(terms) == 0 {
		return nil
	}
	m := &termMatcher{
		nodes: make([]termTrieNode, 1, len(terms)*6+1),
	}
	for _, t := range terms {
		if t == "" {
			continue
		}
		b0 := t[0]
		if b0 < 128 {
			m.firstASCII[b0] = true
		} else {
			m.firstNonASCII[b0-128] = true
		}
		cur := int32(0)
		for i := 0; i < len(t); i++ {
			b := t[i]
			var next int32
			if b < 128 {
				next = m.nodes[cur].ascii[b]
				if next == 0 {
					next = int32(len(m.nodes))
					m.nodes = append(m.nodes, termTrieNode{})
					m.nodes[cur].ascii[b] = next
				}
			} else {
				if m.nodes[cur].ext == nil {
					m.nodes[cur].ext = make(map[byte]int32, 4)
				}
				next = m.nodes[cur].ext[b]
				if next == 0 {
					next = int32(len(m.nodes))
					m.nodes = append(m.nodes, termTrieNode{})
					m.nodes[cur].ext[b] = next
				}
			}
			cur = next
		}
		m.nodes[cur].isTerm = true
		m.hasTerms = true
	}
	if !m.hasTerms {
		return nil
	}
	return m
}

func (m *termMatcher) findAll(text string, offset int, dst []termSpan) []termSpan {
	if m == nil || !m.hasTerms || text == "" {
		return dst
	}
	n := len(text)
	pos := 0
	for pos < n {
		b0 := text[pos]
		var canStart bool
		if b0 < 128 {
			canStart = m.firstASCII[b0]
		} else {
			canStart = m.firstNonASCII[b0-128]
		}
		if !canStart || (pos > 0 && isWordByte(text[pos-1])) {
			pos++
			continue
		}
		cur := int32(0)
		bestEnd := -1
		for end := pos; end < n; end++ {
			b := text[end]
			var next int32
			if b < 128 {
				next = m.nodes[cur].ascii[b]
			} else if ext := m.nodes[cur].ext; ext != nil {
				next = ext[b]
			}
			if next == 0 {
				break
			}
			cur = next
			if m.nodes[cur].isTerm && (end+1 == n || !isWordByte(text[end+1])) {
				bestEnd = end + 1
			}
		}
		if bestEnd > pos {
			dst = append(dst, termSpan{start: offset + pos, end: offset + bestEnd})
			pos = bestEnd
			continue
		}
		pos++
	}
	return dst
}

func (m *termMatcher) replaceAll(text, repl string) string {
	if m == nil || !m.hasTerms || text == "" {
		return text
	}
	var spansBuf [16]termSpan
	spans := m.findAll(text, 0, spansBuf[:0])
	if len(spans) == 0 {
		return text
	}
	var b strings.Builder
	b.Grow(len(text))
	pos := 0
	for _, s := range spans {
		b.WriteString(text[pos:s.start])
		b.WriteString(repl)
		pos = s.end
	}
	b.WriteString(text[pos:])
	return b.String()
}

func stringSlicesEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func getStaticTermMatcher(custom []string) *termMatcher {
	var builtIn []string
	if r, err := LoadTranslationRules(); err == nil {
		builtIn = r.ProtectedTerms
	}
	if cur := staticTermMatcher.Load(); cur != nil && cur.builtInCount == len(builtIn) && stringSlicesEqual(cur.custom, custom) {
		return cur.matcher
	}
	staticTermBuildMu.Lock()
	defer staticTermBuildMu.Unlock()
	if cur := staticTermMatcher.Load(); cur != nil && cur.builtInCount == len(builtIn) && stringSlicesEqual(cur.custom, custom) {
		return cur.matcher
	}
	all := make([]string, 0, len(builtIn)+len(custom))
	all = append(all, builtIn...)
	all = append(all, custom...)
	cleaned := cleanProtectedTerms(all)
	matcher := buildTermMatcher(cleaned)
	var customCopy []string
	if len(custom) > 0 {
		customCopy = make([]string, len(custom))
		copy(customCopy, custom)
	}
	staticTermMatcher.Store(&staticTermEntry{
		builtInCount: len(builtIn),
		custom:       customCopy,
		matcher:      matcher,
	})
	return matcher
}

// findExtraKeepSpans matches only the small per-segment list of dynamic keep_original terms
// without recompiling the global built-in matcher.
func findExtraKeepSpans(text string, offset int, extraKeep []string, dst []termSpan) []termSpan {
	if text == "" || len(extraKeep) == 0 {
		return dst
	}
	n := len(text)
	for _, raw := range extraKeep {
		term := strings.TrimSpace(raw)
		if term == "" || len(term) > 64 || strings.ContainsAny(term, "\r\n") {
			continue
		}
		tl := len(term)
		if tl > n {
			continue
		}
		pos := 0
		for pos <= n-tl {
			idx := strings.Index(text[pos:], term)
			if idx < 0 {
				break
			}
			start := pos + idx
			end := start + tl
			if (start == 0 || !isWordByte(text[start-1])) && (end == n || !isWordByte(text[end])) {
				dst = append(dst, termSpan{start: offset + start, end: offset + end})
				pos = end
				continue
			}
			pos = start + 1
		}
	}
	return dst
}

func replaceExtraKeepTerms(text string, extraKeep []string, repl string) string {
	if text == "" || len(extraKeep) == 0 {
		return text
	}
	var buf [8]termSpan
	spans := findExtraKeepSpans(text, 0, extraKeep, buf[:0])
	if len(spans) == 0 {
		return text
	}
	sort.Slice(spans, func(i, j int) bool {
		if spans[i].start != spans[j].start {
			return spans[i].start < spans[j].start
		}
		return spans[i].end > spans[j].end
	})
	var b strings.Builder
	b.Grow(len(text))
	pos := 0
	for _, s := range spans {
		if s.start < pos {
			continue
		}
		b.WriteString(text[pos:s.start])
		b.WriteString(repl)
		pos = s.end
	}
	b.WriteString(text[pos:])
	return b.String()
}

func extractKeepOriginalTerms(matchedGlossary []store.GlossaryEntry) []string {
	if len(matchedGlossary) == 0 {
		return nil
	}
	var extra []string
	for _, e := range matchedGlossary {
		if e.KeepOriginal {
			if t := strings.TrimSpace(e.EN); t != "" {
				extra = append(extra, t)
			}
		}
	}
	return extra
}

func splitTermMatcher(custom []string) (*termMatcher, []string) {
	if len(custom) <= 32 {
		return getStaticTermMatcher(nil), custom
	}
	return getStaticTermMatcher(custom), nil
}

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
