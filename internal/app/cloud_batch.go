package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/store"
)

const (
	cloudBatchMaxSegments = 8
	cloudBatchMaxChars    = 1500
	cloudBatchSingleLimit = 300
)

type batchPlanItem struct {
	Priority int
	Runes    int
}

func canBatchCloudRoute(rt routeEntry) bool {
	if rt.kind != "llm" {
		return false
	}
	model := strings.TrimSpace(rt.model)
	if model == "" {
		model = strings.TrimSpace(rt.channel.Model)
	}
	return !SingleTextModel(model)
}

// planCloudBatches partitions item indices by Priority (so viewport priority 0 never mixes
// with background priorities), isolates segments longer than cloudBatchSingleLimit, and
// greedily packs remaining segments up to cloudBatchMaxSegments and cloudBatchMaxChars.
// Returned batches are ordered from lowest priority value (highest urgency) to highest.
func planCloudBatches(items []batchPlanItem) [][]int {
	if len(items) == 0 {
		return nil
	}
	byPrio := make(map[int][]int, 4)
	var prios []int
	for i, it := range items {
		if _, ok := byPrio[it.Priority]; !ok {
			prios = append(prios, it.Priority)
		}
		byPrio[it.Priority] = append(byPrio[it.Priority], i)
	}
	sort.Ints(prios)

	var batches [][]int
	for _, p := range prios {
		idxs := byPrio[p]
		var cur []int
		curChars := 0
		flush := func() {
			if len(cur) > 0 {
				b := make([]int, len(cur))
				copy(b, cur)
				batches = append(batches, b)
				cur = cur[:0]
				curChars = 0
			}
		}
		for _, idx := range idxs {
			r := items[idx].Runes
			if r > cloudBatchSingleLimit {
				batches = append(batches, []int{idx})
				continue
			}
			if len(cur) >= cloudBatchMaxSegments || (len(cur) > 0 && curChars+r > cloudBatchMaxChars) {
				flush()
			}
			cur = append(cur, idx)
			curChars += r
		}
		flush()
	}
	return batches
}

type batchParseResult struct {
	translations []string
	valid        []bool
	reasons      []string
	wholeFailed  bool
}

// parseAndValidateBatchResponse strictly parses a JSON array of {"id":"tN","text":"..."}
// objects and validates each segment independently. Missing IDs, duplicate IDs, out-of-order
// pairs, and segments failing ValidTranslatedSegment or looksLikeNonTranslation are marked
// invalid so only those segments fall back to the single-segment retry path.
// On whole-response parse failure, every segment is marked invalid.
func parseAndValidateBatchResponse(raw string, sources []string, targetLang string) batchParseResult {
	n := len(sources)
	res := batchParseResult{
		translations: make([]string, n),
		valid:        make([]bool, n),
		reasons:      make([]string, n),
	}
	markAll := func(reason string) batchParseResult {
		res.wholeFailed = true
		for i := range res.reasons {
			res.reasons[i] = reason
		}
		return res
	}
	if n == 0 {
		return res
	}

	cleaned := stripCodeFences(raw)
	if cleaned == "" {
		return markAll("empty_response")
	}
	type rawBatchItem struct {
		ID   *string `json:"id"`
		Text *string `json:"text"`
	}
	dec := json.NewDecoder(strings.NewReader(cleaned))
	var parsed []rawBatchItem
	if err := dec.Decode(&parsed); err != nil || len(parsed) == 0 {
		return markAll("invalid_batch_json")
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return markAll("invalid_batch_json")
	}

	expected := make(map[string]int, n)
	for i := 0; i < n; i++ {
		expected[fmt.Sprintf("t%d", i)] = i
	}

	type indexedItem struct {
		idx  int
		text string
	}
	seenCount := make([]int, n)
	ordered := make([]indexedItem, 0, len(parsed))
	for _, it := range parsed {
		if it.ID == nil {
			continue
		}
		idx, ok := expected[*it.ID]
		if !ok {
			continue
		}
		seenCount[idx]++
		if it.Text == nil {
			res.reasons[idx] = "missing_text"
			continue
		}
		ordered = append(ordered, indexedItem{idx: idx, text: *it.Text})
	}

	for i := 0; i < n; i++ {
		if seenCount[i] == 0 {
			res.reasons[i] = "missing_id"
		} else if seenCount[i] > 1 {
			res.reasons[i] = "duplicate_id"
		}
	}

	// Filter to unique expected IDs preserving response order, then flag any pair involved
	// in an inversion (misordered) while leaving missing IDs' neighbors untouched.
	unique := make([]indexedItem, 0, len(ordered))
	for _, it := range ordered {
		if seenCount[it.idx] == 1 {
			unique = append(unique, it)
		}
	}
	misordered := make([]bool, n)
	for a := 0; a < len(unique); a++ {
		for b := a + 1; b < len(unique); b++ {
			if unique[a].idx > unique[b].idx {
				misordered[unique[a].idx] = true
				misordered[unique[b].idx] = true
			}
		}
	}
	for _, it := range unique {
		if misordered[it.idx] {
			res.reasons[it.idx] = "misordered"
			continue
		}
		if looksLikeNonTranslation(sources[it.idx], it.text, targetLang) {
			res.reasons[it.idx] = errCodeCloudNonTranslation
			continue
		}
		if !ValidTranslatedSegment(sources[it.idx], it.text) {
			res.reasons[it.idx] = "invalid_response"
			continue
		}
		res.translations[it.idx] = it.text
		res.valid[it.idx] = true
	}
	return res
}

func mergeProtectedTerms(lists [][]string) []string {
	seen := make(map[string]struct{})
	var out []string
	for _, list := range lists {
		for _, t := range list {
			trimmed := strings.TrimSpace(t)
			if trimmed == "" {
				continue
			}
			if _, ok := seen[trimmed]; ok {
				continue
			}
			seen[trimmed] = struct{}{}
			out = append(out, trimmed)
		}
	}
	sort.Strings(out)
	return out
}

func mergeGlossaryEntries(lists [][]store.GlossaryEntry) []store.GlossaryEntry {
	seen := make(map[string]struct{})
	var out []store.GlossaryEntry
	for _, list := range lists {
		for _, e := range list {
			key := e.ENNorm
			if key == "" {
				key = strings.ToLower(strings.TrimSpace(e.EN))
			}
			if key == "" {
				continue
			}
			if _, ok := seen[key]; ok {
				continue
			}
			seen[key] = struct{}{}
			out = append(out, e)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].ENNorm < out[j].ENNorm
	})
	return out
}

type cloudBatchResult struct {
	parsed      batchParseResult
	proto       string
	adaptations []string
	calls       int
	err         error
}

// translateCloudBatchOpts sends multiple segments (>= 2) in one cloud LLM request using
// numbered segment delimiters and parses/validates each segment independently.
// Route/HTTP/transport errors are returned in err; per-segment or whole-batch parse/validation
// failures return err == nil with invalid entries marked in parsed.valid.
func (a *App) translateCloudBatchOpts(ctx context.Context, ch Channel, modelOverride string, sources []string, targetLang, trace string, glossaryLists [][]store.GlossaryEntry, recordUsage, persistDetected bool) cloudBatchResult {
	root := a.root()
	modelID := strings.TrimSpace(modelOverride)
	if modelID == "" {
		modelID = strings.TrimSpace(ch.Model)
	}
	if modelID == "" {
		return cloudBatchResult{err: &protocolHTTPError{Code: "model_required", Permanent: true}}
	}
	custom := root.customProtectedTerms()
	protLists := make([][]string, len(sources))
	totalChars := 0
	for i, s := range sources {
		protLists[i] = matchedProtectedTerms(s, custom)
		totalChars += utf8.RuneCountInString(s)
	}
	mergedProtected := mergeProtectedTerms(protLists)
	mergedGlossary := mergeGlossaryEntries(glossaryLists)

	prompt, pErr := BuildCloudTranslationPrompt(modelID, sources, targetLang, mergedProtected, mergedGlossary, false)
	if pErr != nil {
		return cloudBatchResult{err: pErr}
	}
	combinedSource := strings.Join(sources, "\n")
	res, proto, learned, err := root.callLLMChannelWithPromptOpts(ctx, ch, modelID, prompt, combinedSource, targetLang, trace, persistDetected, true)

	var st *store.Store
	if recordUsage {
		st = root.ensureTranslationStore()
	}
	if st != nil {
		if err == nil {
			_ = st.RecordUsage(store.UsageAttempt{
				Channel:          "cloud",
				ModelKey:         modelID,
				PromptTokens:     res.promptTokens,
				CompletionTokens: res.completionTokens,
				Chars:            int64(totalChars),
				Estimated:        res.estimated,
			})
		} else {
			_ = st.RecordUsage(store.UsageAttempt{
				Channel:  "cloud",
				ModelKey: modelID,
				Chars:    int64(totalChars),
			})
		}
	}
	if err != nil {
		return cloudBatchResult{proto: proto, adaptations: learned, calls: 1, err: err}
	}
	parsed := parseAndValidateBatchResponse(res.text, sources, targetLang)
	return cloudBatchResult{
		parsed:      parsed,
		proto:       proto,
		adaptations: learned,
		calls:       1,
	}
}
