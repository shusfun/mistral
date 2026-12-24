package store

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// CacheTierCloud restricts model cache lookups and cross-scope fallback to cloud
	// channels (user revisions and enabled dictionary packs remain higher priority).
	CacheTierCloud = "cloud"

	// SourceCacheTemplate marks lookup/stream hits synthesized by a trusted cached template.
	SourceCacheTemplate = "cache-template"

	maxTemplateSourceBytes = 4000
	maxTemplateSlots       = 24
)

// TemplateSourceTrust describes whether a translation source may seed reusable templates.
type TemplateSourceTrust string

const (
	TemplateTrustNone    TemplateSourceTrust = ""
	TemplateTrustCloud   TemplateSourceTrust = "cloud"
	TemplateTrustPack    TemplateSourceTrust = "pack"
	TemplateTrustCurated TemplateSourceTrust = "curated" // reserved for future review-model verified entries
)

// TemplateTrustForModelEntry returns the template trust level for a model cache entry.
// Local model outputs are never trusted as template sources unless explicitly verified
// by a future curation step.
func TemplateTrustForModelEntry(channel, scope string) TemplateSourceTrust {
	if isLocalScope(scope) || channel == "local" {
		return TemplateTrustNone
	}
	if channel == "cloud" || strings.HasPrefix(strings.TrimSpace(scope), "cloud:") {
		return TemplateTrustCloud
	}
	return TemplateTrustNone
}

func isLocalScope(scope string) bool {
	return strings.HasPrefix(strings.TrimSpace(scope), "local:")
}

type slotKind struct {
	name string
	re   *regexp.Regexp
}

type slotVal struct {
	kind  string
	value string
}

type templateSpan struct {
	start int
	end   int
	kind  string
	value string
}

var (
	reCollapseWS = regexp.MustCompile(`\s+`)
	// Order matters: more specific patterns first (adapted from G1 replay analysis).
	slotPatterns = []slotKind{
		{"PH", regexp.MustCompile(`__QY\d+__`)},
		{"URL", regexp.MustCompile(`https?://[^\s<>"）)、。，；：！？「」『』【】《》]*[^\s<>"）)、。，；：！？「」『』【】《》.,!?;:'"\]}>]`)},
		{"WINPATH", regexp.MustCompile(`[A-Za-z]:\\[^\s"'` + "`" + `<>|]+`)},
		{"UNIXPATH", regexp.MustCompile(`(?:^|\s)((?:/|\./|\.\./)[A-Za-z0-9._-]+(?:/[A-Za-z0-9._:-]+)+)`)},
		{"RELPATH", regexp.MustCompile(`\b[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+\.(?:go|ts|tsx|js|jsx|mjs|cjs|py|md|json|ya?ml|sql|toml|html|css|sh|ps1|txt|log|rs|java|kt|swift|c|cpp|h|proto)(?::\d+(?:-\d+)?)?\b`)},
		{"UUID", regexp.MustCompile(`\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b`)},
		{"HASH", regexp.MustCompile(`\b[0-9a-fA-F]{7,64}\b`)},
		{"VER", regexp.MustCompile(`\bv?\d+\.\d+(?:\.\d+)+(?:-[A-Za-z0-9.]+)?\b|\bv\d+\.\d+\b`)},
		{"DUR", regexp.MustCompile(`\b\d+(?:\.\d+)?\s*(?:ms|s|m|h|d|min|mins|sec|secs|hr|hrs|us|µs|ns)\b`)},
		{"SIZE", regexp.MustCompile(`\b\d+(?:\.\d+)?\s*(?:KiB|MiB|GiB|TiB|KB|MB|GB|TB|bytes|B)\b`)},
		{"CODE", regexp.MustCompile(strings.Join([]string{
			`[A-Za-z_][A-Za-z0-9_]*(?:(?:\.|::)[A-Za-z_][A-Za-z0-9_]*)+(?:\(\))?`,
			`[A-Za-z_][A-Za-z0-9_]*\(\)`,
			`[A-Za-z0-9]+_[A-Za-z0-9_]*`,
			`[a-z]+[0-9]*[A-Z][A-Za-z0-9]*`,
			`[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*`,
			`--[a-z][a-z0-9-]*`,
		}, "|"))},
		{"NUM", regexp.MustCompile(`\b\d{1,3}(?:,\d{3})+(?:\.\d+)?%?\b|\b\d+(?:\.\d+)?%?`)},
	}
	reLeadingTrailPunct = regexp.MustCompile(`^[\s.,!?;:…'"“”‘’()\[\]{}（）【】《》「」『』、，。！？；：—–\-·•▪▸◦‣⁃*]+|[\s.,!?;:…'"“”‘’()\[\]{}（）【】《》「」『』、，。！？；：—–\-·•▪▸◦‣⁃*]+$`)
	reWord              = regexp.MustCompile(`[A-Za-z]{2,}`)
	reHan               = regexp.MustCompile(`[\p{Han}]{2,}`)
	reSlotToken         = regexp.MustCompile(`\{\{S(\d+):([A-Z]+)\}\}`)
)

// NormalizeLooseSource normalizes whitespace, casing, and leading/trailing punctuation
// on top of NormalizeSource without altering exact-cache ModelBaseKey hashing.
func NormalizeLooseSource(raw string) string {
	s := NormalizeSource(raw)
	if s == "" {
		return ""
	}
	s = strings.ToLower(s)
	s = reCollapseWS.ReplaceAllString(s, " ")
	s = strings.TrimSpace(s)
	s = reLeadingTrailPunct.ReplaceAllString(s, "")
	return strings.TrimSpace(s)
}

func ModelNormKey(source, sourceLang, targetLang string) []byte {
	loose := NormalizeLooseSource(source)
	if loose == "" {
		return nil
	}
	payload, _ := json.Marshal([]string{
		loose,
		NormalizeLang(sourceLang),
		NormalizeLang(targetLang),
	})
	sum := sha256.Sum256(payload)
	return sum[:]
}

func ModelTemplateKey(tpl, sourceLang, targetLang string) []byte {
	if tpl == "" {
		return nil
	}
	payload, _ := json.Marshal([]string{
		tpl,
		NormalizeLang(sourceLang),
		NormalizeLang(targetLang),
	})
	sum := sha256.Sum256(payload)
	return sum[:]
}

func templatize(raw string) (string, []slotVal) {
	// Trim leading/trailing punctuation BEFORE replacing slots so {{S0:KIND}} delimiters are never stripped.
	s := NormalizeSource(raw)
	if s == "" || len(s) > maxTemplateSourceBytes {
		return "", nil
	}
	s = reLeadingTrailPunct.ReplaceAllString(s, "")
	s = strings.TrimSpace(s)
	if s == "" {
		return "", nil
	}
	occupied := make([]bool, len(s))
	var spans []templateSpan
	for _, sk := range slotPatterns {
		locs := sk.re.FindAllStringSubmatchIndex(s, -1)
		for _, loc := range locs {
			st, en := loc[0], loc[1]
			if sk.name == "UNIXPATH" && len(loc) >= 4 && loc[2] >= 0 {
				st, en = loc[2], loc[3]
			}
			val := s[st:en]
			// Guard HASH against pure-letter English words that happen to be 7 hex chars.
			if sk.name == "HASH" {
				hasDigit := false
				for _, r := range val {
					if unicode.IsDigit(r) {
						hasDigit = true
						break
					}
				}
				if !hasDigit {
					continue
				}
			}
			if en <= st {
				continue
			}
			overlap := false
			for i := st; i < en; i++ {
				if occupied[i] {
					overlap = true
					break
				}
			}
			if overlap {
				continue
			}
			for i := st; i < en; i++ {
				occupied[i] = true
			}
			spans = append(spans, templateSpan{start: st, end: en, kind: sk.name, value: val})
			if len(spans) > maxTemplateSlots {
				return "", nil
			}
		}
	}
	if len(spans) == 0 {
		return NormalizeLooseSource(s), nil
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i].start < spans[j].start })
	var b strings.Builder
	vals := make([]slotVal, 0, len(spans))
	pos := 0
	for i, sp := range spans {
		b.WriteString(s[pos:sp.start])
		fmt.Fprintf(&b, "{{S%d:%s}}", i, sp.kind)
		vals = append(vals, slotVal{kind: sp.kind, value: sp.value})
		pos = sp.end
	}
	b.WriteString(s[pos:])
	tpl := reCollapseWS.ReplaceAllString(b.String(), " ")
	tpl = strings.TrimSpace(tpl)
	// Lowercase only non-slot parts so slot tokens remain canonical.
	var nb strings.Builder
	last := 0
	for _, loc := range reSlotToken.FindAllStringIndex(tpl, -1) {
		nb.WriteString(strings.ToLower(tpl[last:loc[0]]))
		nb.WriteString(tpl[loc[0]:loc[1]])
		last = loc[1]
	}
	nb.WriteString(strings.ToLower(tpl[last:]))
	return strings.TrimSpace(nb.String()), vals
}

func hasProse(tpl string) bool {
	stripped := reSlotToken.ReplaceAllString(tpl, " ")
	return reWord.MatchString(stripped) || reHan.MatchString(stripped)
}

// buildTransTemplate replaces each slot value in translation with its token, requiring exact 1-to-1 match.
func buildTransTemplate(trans string, vals []slotVal) (string, bool) {
	if len(vals) == 0 || trans == "" || len(trans) > maxTemplateSourceBytes*4 {
		return "", false
	}
	type idxVal struct {
		idx int
		sv  slotVal
	}
	ivs := make([]idxVal, len(vals))
	for i, v := range vals {
		ivs[i] = idxVal{idx: i, sv: v}
	}
	// Replace longest values first to prevent partial overlap (e.g. "1" inside "10").
	sort.Slice(ivs, func(i, j int) bool {
		if len(ivs[i].sv.value) != len(ivs[j].sv.value) {
			return len(ivs[i].sv.value) > len(ivs[j].sv.value)
		}
		return ivs[i].idx < ivs[j].idx
	})
	occupied := make([]bool, len(trans))
	type rep struct {
		start int
		end   int
		tok   string
	}
	reps := make([]rep, 0, len(vals))
	for _, iv := range ivs {
		v := iv.sv.value
		if v == "" {
			return "", false
		}
		found := -1
		searchFrom := 0
		for searchFrom <= len(trans)-len(v) {
			idx := strings.Index(trans[searchFrom:], v)
			if idx < 0 {
				break
			}
			st := searchFrom + idx
			en := st + len(v)
			// UTF-8 safe digit boundary check for pure numbers.
			if iv.sv.kind == "NUM" {
				leftDigit := false
				if st > 0 {
					r, _ := utf8.DecodeLastRuneInString(trans[:st])
					leftDigit = unicode.IsDigit(r)
				}
				rightDigit := false
				if en < len(trans) {
					r, _ := utf8.DecodeRuneInString(trans[en:])
					rightDigit = unicode.IsDigit(r)
				}
				if leftDigit || rightDigit {
					searchFrom = st + 1
					continue
				}
			}
			ov := false
			for i := st; i < en; i++ {
				if occupied[i] {
					ov = true
					break
				}
			}
			if !ov {
				found = st
				break
			}
			searchFrom = st + 1
		}
		if found < 0 {
			return "", false
		}
		for i := found; i < found+len(v); i++ {
			occupied[i] = true
		}
		reps = append(reps, rep{start: found, end: found + len(v), tok: fmt.Sprintf("{{S%d:%s}}", iv.idx, iv.sv.kind)})
	}
	sort.Slice(reps, func(i, j int) bool { return reps[i].start < reps[j].start })
	var b strings.Builder
	pos := 0
	for _, r := range reps {
		b.WriteString(trans[pos:r.start])
		b.WriteString(r.tok)
		pos = r.end
	}
	b.WriteString(trans[pos:])
	return b.String(), true
}

// fillTemplate performs single-pass token substitution so slot values cannot inject fake tokens.
func fillTemplate(transTpl string, vals []slotVal) (string, bool) {
	if transTpl == "" || len(vals) == 0 {
		return "", false
	}
	allValid := true
	seen := 0
	out := reSlotToken.ReplaceAllStringFunc(transTpl, func(tok string) string {
		m := reSlotToken.FindStringSubmatch(tok)
		if len(m) < 3 {
			allValid = false
			return tok
		}
		idx, err := strconv.Atoi(m[1])
		if err != nil || idx < 0 || idx >= len(vals) || vals[idx].kind != m[2] {
			allValid = false
			return tok
		}
		seen++
		return vals[idx].value
	})
	if !allValid || seen == 0 {
		return "", false
	}
	return out, true
}

func extractCacheTemplate(source, translation string) (tpl, transTpl string, ok bool) {
	tpl, vals := templatize(source)
	if len(vals) == 0 || !hasProse(tpl) {
		return "", "", false
	}
	tt, ok := buildTransTemplate(translation, vals)
	if !ok {
		return "", "", false
	}
	return tpl, tt, true
}
