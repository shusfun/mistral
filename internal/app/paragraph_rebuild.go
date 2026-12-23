package app

import (
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"
)

type RebuiltParagraph struct {
	Merged   string `json:"merged"`
	Raw      string `json:"raw"`
	Verbatim bool   `json:"verbatim,omitempty"`
}

var (
	rebuildOnce         sync.Once
	rebuildErr          error
	listMarkerRe        *regexp.Regexp
	headingSectionRe    *regexp.Regexp
	headingBlockedEndRe *regexp.Regexp
	hyphenLineEndRe     *regexp.Regexp
	hyphenNextStartRe   *regexp.Regexp
	codeFenceRe         *regexp.Regexp
	codeLineRe          *regexp.Regexp
	cjkCharRe           *regexp.Regexp
	trailingAsciiHyphen = regexp.MustCompile(`[A-Za-z]-$`)
	startsLowerAscii    = regexp.MustCompile(`^[a-z]`)
)

func ensureRebuildMatchers() (*ParagraphRebuildRule, error) {
	r, err := LoadTranslationRules()
	if err != nil {
		return nil, err
	}
	rebuildOnce.Do(func() {
		cfg := r.ParagraphRebuild
		compile := func(pat string) *regexp.Regexp {
			if rebuildErr != nil {
				return nil
			}
			var re *regexp.Regexp
			re, rebuildErr = regexp.Compile(pat)
			return re
		}
		listMarkerRe = compile(cfg.ListMarkerPattern)
		headingSectionRe = compile(cfg.HeadingSectionPattern)
		headingBlockedEndRe = compile(cfg.HeadingBlockedEndPattern)
		hyphenLineEndRe = compile(cfg.HyphenLineEndPattern)
		hyphenNextStartRe = compile(cfg.HyphenNextStartPattern)
		codeFenceRe = compile(cfg.CodeFencePattern)
		codeLineRe = compile(cfg.CodeLinePattern)
		cjkCharRe = compile(cfg.CjkCharPattern)
	})
	if rebuildErr != nil {
		return nil, rebuildErr
	}
	return &r.ParagraphRebuild, nil
}

func firstRuneStr(s string) string {
	if s == "" {
		return ""
	}
	r, _ := utf8.DecodeRuneInString(s)
	return string(r)
}

func lastRuneStr(s string) string {
	if s == "" {
		return ""
	}
	r, _ := utf8.DecodeLastRuneInString(s)
	return string(r)
}

func isStandaloneHeadingGo(cfg *ParagraphRebuildRule, prevTrimmed, currTrimmed string, accumulatedLines int) bool {
	if accumulatedLines > 1 {
		return false
	}
	if listMarkerRe.MatchString(prevTrimmed) {
		return false
	}
	if headingBlockedEndRe.MatchString(prevTrimmed) {
		return false
	}
	if startsLowerAscii.MatchString(currTrimmed) {
		return false
	}

	prevLen := utf8.RuneCountInString(prevTrimmed)
	if headingSectionRe.MatchString(prevTrimmed) && prevLen <= cfg.HeadingMaxChars*2 {
		return true
	}

	hasCjk := cjkCharRe.MatchString(prevTrimmed)
	maxLen := cfg.HeadingMaxChars
	shortLen := cfg.HeadingShortChars
	if hasCjk {
		maxLen = cfg.HeadingMaxCjkChars
		shortLen = cfg.HeadingShortCjkChars
	}
	if prevLen > maxLen {
		return false
	}
	if prevLen <= shortLen {
		return true
	}

	currLen := utf8.RuneCountInString(currTrimmed)
	return currLen > 0 && float64(prevLen)/float64(currLen) <= cfg.HeadingMaxRatio
}

func shouldKeepLineBreakGo(cfg *ParagraphRebuildRule, prevTrimmed, currTrimmed string, accumulatedLines int) bool {
	if codeLineRe.MatchString(prevTrimmed) || codeLineRe.MatchString(currTrimmed) {
		return true
	}
	if listMarkerRe.MatchString(currTrimmed) {
		return true
	}
	return isStandaloneHeadingGo(cfg, prevTrimmed, currTrimmed, accumulatedLines)
}

func MergeTwoLines(mergedSoFar, nextTrimmed string) string {
	if mergedSoFar == "" {
		return nextTrimmed
	}
	if nextTrimmed == "" {
		return mergedSoFar
	}
	if _, err := ensureRebuildMatchers(); err == nil {
		if hyphenLineEndRe.MatchString(mergedSoFar) && hyphenNextStartRe.MatchString(nextTrimmed) {
			return mergedSoFar[:len(mergedSoFar)-1] + nextTrimmed
		}
		if trailingAsciiHyphen.MatchString(mergedSoFar) {
			return mergedSoFar + nextTrimmed
		}
		lastCh := lastRuneStr(mergedSoFar)
		firstCh := firstRuneStr(nextTrimmed)
		if cjkCharRe.MatchString(lastCh) || cjkCharRe.MatchString(firstCh) {
			return mergedSoFar + nextTrimmed
		}
	}
	return mergedSoFar + " " + nextTrimmed
}

type fenceMarker struct {
	char    rune
	length  int
	hasRest bool
}

func parseFenceMarkerGo(line string) (fenceMarker, bool) {
	if !codeFenceRe.MatchString(line) {
		return fenceMarker{}, false
	}
	t := strings.TrimSpace(line)
	if t == "" {
		return fenceMarker{}, false
	}
	ch, _ := utf8.DecodeRuneInString(t)
	length := 0
	rest := t
	for rest != "" {
		r, size := utf8.DecodeRuneInString(rest)
		if r != ch {
			break
		}
		length++
		rest = rest[size:]
	}
	return fenceMarker{
		char:    ch,
		length:  length,
		hasRest: strings.TrimSpace(rest) != "",
	}, true
}

func isClosingFenceGo(line string, openChar rune, openLen int) bool {
	m, ok := parseFenceMarkerGo(line)
	return ok && m.char == openChar && m.length >= openLen && !m.hasRest
}

// isVerbatimFencedCode reports whether source is a single fenced code block
// (optionally indented, closed or unclosed, with no trailing non-blank prose)
// using the same fence recognition rules as RebuildParagraphs (ADR 0013).
func isVerbatimFencedCode(source string) bool {
	if source == "" {
		return false
	}
	if _, err := ensureRebuildMatchers(); err != nil {
		return false
	}
	norm := strings.ReplaceAll(strings.ReplaceAll(source, "\r\n", "\n"), "\r", "\n")
	lines := strings.Split(norm, "\n")
	open, ok := parseFenceMarkerGo(lines[0])
	if !ok {
		return false
	}
	for i := 1; i < len(lines); i++ {
		if isClosingFenceGo(lines[i], open.char, open.length) {
			for j := i + 1; j < len(lines); j++ {
				if strings.TrimSpace(lines[j]) != "" {
					return false
				}
			}
			return true
		}
	}
	return true
}

func RebuildParagraphs(input string, preserveLineBreaks bool) []RebuiltParagraph {
	norm := strings.ReplaceAll(strings.ReplaceAll(input, "\r\n", "\n"), "\r", "\n")
	lines := strings.Split(norm, "\n")

	cfg, err := ensureRebuildMatchers()
	if err != nil {
		// Fallback to simple line split if rules somehow fail to compile
		out := make([]RebuiltParagraph, 0, len(lines))
		for _, line := range lines {
			t := strings.TrimSpace(line)
			if t != "" {
				out = append(out, RebuiltParagraph{Merged: t, Raw: t})
			}
		}
		return out
	}

	out := make([]RebuiltParagraph, 0)
	type fenceAccum struct {
		char   rune
		length int
		lines  []string
	}
	var fence *fenceAccum
	flushFence := func() {
		if fence == nil {
			return
		}
		block := strings.Join(fence.lines, "\n")
		out = append(out, RebuiltParagraph{
			Merged:   block,
			Raw:      block,
			Verbatim: true,
		})
		fence = nil
	}

	if preserveLineBreaks {
		for _, rawLine := range lines {
			if fence != nil {
				fence.lines = append(fence.lines, rawLine)
				if isClosingFenceGo(rawLine, fence.char, fence.length) {
					flushFence()
				}
				continue
			}
			if open, ok := parseFenceMarkerGo(rawLine); ok {
				fence = &fenceAccum{char: open.char, length: open.length, lines: []string{rawLine}}
				continue
			}
			t := strings.TrimSpace(rawLine)
			if t != "" {
				out = append(out, RebuiltParagraph{Merged: t, Raw: t})
			}
		}
		flushFence()
		return out
	}

	type accum struct {
		merged      string
		rawLines    []string
		prevTrimmed string
	}
	var acc *accum

	flush := func() {
		if acc == nil {
			return
		}
		out = append(out, RebuiltParagraph{
			Merged: acc.merged,
			Raw:    strings.Join(acc.rawLines, "\n"),
		})
		acc = nil
	}

	for _, rawLine := range lines {
		if fence != nil {
			fence.lines = append(fence.lines, rawLine)
			if isClosingFenceGo(rawLine, fence.char, fence.length) {
				flushFence()
			}
			continue
		}
		if open, ok := parseFenceMarkerGo(rawLine); ok {
			flush()
			fence = &fenceAccum{char: open.char, length: open.length, lines: []string{rawLine}}
			continue
		}
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" {
			flush()
			continue
		}
		if acc == nil {
			acc = &accum{merged: trimmed, rawLines: []string{trimmed}, prevTrimmed: trimmed}
			continue
		}
		if shouldKeepLineBreakGo(cfg, acc.prevTrimmed, trimmed, len(acc.rawLines)) {
			flush()
			acc = &accum{merged: trimmed, rawLines: []string{trimmed}, prevTrimmed: trimmed}
		} else {
			acc.merged = MergeTwoLines(acc.merged, trimmed)
			acc.rawLines = append(acc.rawLines, trimmed)
			acc.prevTrimmed = trimmed
		}
	}
	flush()
	flushFence()
	return out
}
