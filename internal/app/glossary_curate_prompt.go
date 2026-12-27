package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/shusfun/mistral/internal/store"
)

func isValidCandidateWord(w string) bool {
	if len(w) < 4 || len(w) > 32 {
		return false
	}
	if curateStopwords[w] {
		return false
	}
	for i := 0; i < len(w); i++ {
		if w[i] < 'a' || w[i] > 'z' {
			return false
		}
	}
	return true
}

func extractCurateCandidates(samples []store.CacheSample, protectedTerms []string, skipNorms map[string]bool) []curateCandidate {
	protectedSet := make(map[string]bool)
	if r, err := LoadTranslationRules(); err == nil {
		for _, t := range r.ProtectedTerms {
			protectedSet[store.NormalizeGlossaryTerm(t)] = true
		}
	}
	for _, t := range protectedTerms {
		protectedSet[store.NormalizeGlossaryTerm(t)] = true
	}

	type acc struct {
		en       string
		count    int
		examples []string
		exSeen   map[string]bool
	}
	stats := make(map[string]*acc)
	addCand := func(en, norm, sentence string) {
		if skipNorms[norm] || protectedSet[norm] {
			return
		}
		if len(norm) > store.MaxGlossaryTermRunes {
			return
		}
		a := stats[norm]
		if a == nil {
			a = &acc{en: en, exSeen: make(map[string]bool)}
			stats[norm] = a
		}
		a.count++
		if len(a.examples) < store.MaxGlossaryExamples {
			ex := cleanGlossaryExample(sentence)
			if ex != "" && !a.exSeen[ex] {
				a.exSeen[ex] = true
				a.examples = append(a.examples, ex)
			}
		}
	}

	for _, s := range samples {
		src := s.Source
		// Strip inline placeholders/URLs and code identifiers before candidate mining.
		if _, err := LoadTranslationRules(); err == nil && placeholderRe != nil {
			src = placeholderRe.ReplaceAllString(src, " ")
		}
		src = identifierRe.ReplaceAllString(src, " ")
		words := tokenizeWords(src)
		seenInSeg := make(map[string]bool)
		for i, w := range words {
			if isValidCandidateWord(w.lower) {
				if !seenInSeg[w.lower] {
					seenInSeg[w.lower] = true
					addCand(w.lower, w.lower, s.Source)
				}
			}
			// 2-3 word phrases (only if edge words are meaningful and no sentence break).
			for pLen := 2; pLen <= 3 && i+pLen <= len(words); pLen++ {
				first := words[i].lower
				last := words[i+pLen-1].lower
				if !isValidCandidateWord(first) || !isValidCandidateWord(last) {
					continue
				}
				broken := false
				parts := make([]string, pLen)
				for k := 0; k < pLen; k++ {
					parts[k] = words[i+k].lower
					if k > 0 {
						gap := src[words[i+k-1].end:words[i+k].start]
						if strings.ContainsAny(gap, ".,;:!?()[]{}\n\r") {
							broken = true
							break
						}
					}
				}
				if broken {
					continue
				}
				phrase := strings.Join(parts, " ")
				if !seenInSeg[phrase] {
					seenInSeg[phrase] = true
					addCand(phrase, phrase, s.Source)
				}
			}
		}
	}

	out := make([]curateCandidate, 0, len(stats))
	for norm, a := range stats {
		if a.count < 2 {
			continue
		}
		out = append(out, curateCandidate{
			EN:       a.en,
			ENNorm:   norm,
			Count:    a.count,
			Examples: a.examples,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		if len(out[i].ENNorm) != len(out[j].ENNorm) {
			return len(out[i].ENNorm) > len(out[j].ENNorm)
		}
		return out[i].ENNorm < out[j].ENNorm
	})
	return out
}

func buildCuratePrompt(targetLang string, batch []curateCandidate) string {
	lang := ResolveTargetLanguageRule(targetLang)
	type itemPayload struct {
		EN       string   `json:"en"`
		Count    int      `json:"count"`
		Examples []string `json:"examples"`
	}
	items := make([]itemPayload, len(batch))
	for i, c := range batch {
		items[i] = itemPayload{
			EN:       c.EN,
			Count:    c.Count,
			Examples: c.Examples,
		}
	}
	encoded, _ := json.Marshal(items)
	return fmt.Sprintf(
		"你是软件工程术语整理助手。请从下面的英文候选词及例句中，为目标语言「%s」仅筛选真正具有固定译名或原样保留价值的软件工程、架构、产品或专业领域术语，给出准确、简洁、一致的术语译名或判断是否保留原文。\n严格标准：非专有术语一律不输出或标记 \"reject\":true；严禁收录普通英语单词（如 token、train、target、paged、change、feat、continuous、initial、binary、writing、subject、sharing、restart、reached、passive、nothing、timings、told、hide、ago、three）、时间表达（如 hour ago）、界面短语、普通人名（如 homer、wang、john）、论坛或 GitHub 用户名（如 @xxx、cst1992）、测试例句短语（如 fresh bread、apple trees、concert hall），也禁止把普通英语单词或人名标为 keep_original=true。\n只返回严格的 JSON 数组，不要输出任何额外说明或代码块标记。每项格式：\n{\"en\":\"原词\",\"translation\":\"中文译名\",\"keep_original\":false,\"confidence\":0.0到1.0,\"reject\":false,\"inconsistent_translations\":[\"若观察到不一致译法可列出\"]}\n若某个明确的技术专名/产品名应当保留英文原文，设 keep_original=true 且 translation=\"\"。\n候选词：\n%s",
		lang.PromptName,
		string(encoded),
	)
}

func buildPendingReviewPrompt(targetLang string, batch []store.GlossaryEntry) string {
	lang := ResolveTargetLanguageRule(targetLang)
	type reviewItem struct {
		ID           int64    `json:"id"`
		EN           string   `json:"en"`
		Translation  string   `json:"translation"`
		KeepOriginal bool     `json:"keep_original"`
		Examples     []string `json:"examples,omitempty"`
	}
	items := make([]reviewItem, len(batch))
	for i, e := range batch {
		items[i] = reviewItem{
			ID:           e.ID,
			EN:           e.EN,
			Translation:  e.Translation,
			KeepOriginal: e.KeepOriginal,
			Examples:     e.Examples,
		}
	}
	encoded, _ := json.Marshal(items)
	return fmt.Sprintf(
		"你是软件工程术语审核助手。请严格审核以下待确认词条（目标语言「%s」）：\n1. 只对真正有固定译名或原样保留价值的软件工程、产品或专业领域术语返回：\n{\"id\":词条id,\"action\":\"adopt\",\"translation\":\"准确简洁的译名\",\"keep_original\":false,\"confidence\":0.9}\n（仅对明确的技术专名/产品名才允许设 \"keep_original\":true 且 \"translation\":\"\"）。\n2. 严禁把普通英语单词（如 token、train、target、paged、change、feat、continuous、initial、binary、writing、subject、sharing、restart、reached、passive、nothing、timings、hide、ago、three）、普通人名（如 homer、wang、john）、论坛或 GitHub 用户名（如 @xxx、cst1992）、界面短语标为 keep_original=true 或采纳进术语表，一律返回：\n{\"id\":词条id,\"action\":\"reject\"}\n只返回严格的 JSON 数组，不要输出任何额外说明或代码块标记。\n待确认词条：\n%s",
		lang.PromptName,
		string(encoded),
	)
}

func buildActiveAuditPrompt(targetLang string, batch []store.GlossaryEntry) string {
	lang := ResolveTargetLanguageRule(targetLang)
	type auditItem struct {
		ID           int64    `json:"id"`
		EN           string   `json:"en"`
		Translation  string   `json:"translation"`
		KeepOriginal bool     `json:"keep_original"`
		Examples     []string `json:"examples,omitempty"`
	}
	items := make([]auditItem, len(batch))
	for i, e := range batch {
		items[i] = auditItem{
			ID:           e.ID,
			EN:           e.EN,
			Translation:  e.Translation,
			KeepOriginal: e.KeepOriginal,
			Examples:     e.Examples,
		}
	}
	encoded, _ := json.Marshal(items)
	return fmt.Sprintf(
		"你是软件工程术语库清洗审计助手。请严格审查以下已生效的自动术语词条（目标语言「%s」）：\n1. 若是高质量专业术语且当前译名或 keep_original 正确，返回：{\"id\":词条id,\"action\":\"keep\"}\n2. 若是专业术语但译名不准确或错误标了 keep_original=true，返回：{\"id\":词条id,\"action\":\"update\",\"translation\":\"准确简洁的译名\",\"keep_original\":false,\"confidence\":0.9}\n3. 若是普通英语单词（如 token、train、target、paged、change、feat、continuous、initial、binary、writing、subject、sharing、restart、reached、passive、nothing、hide、ago、three）、普通人名（如 homer、wang、john）、论坛或 GitHub 用户名（如 @xxx、cst1992）、时间或界面短语，一律返回：{\"id\":词条id,\"action\":\"reject\"}\n只返回严格的 JSON 数组，不要输出任何额外说明或代码块标记。\n已生效自动词条：\n%s",
		lang.PromptName,
		string(encoded),
	)
}

func parseActiveAuditJSON(raw string, validIDs map[int64]bool) ([]store.ActiveAuditUpdateItem, []int64, error) {
	cleaned := stripCodeFences(strings.TrimSpace(raw))
	if cleaned == "" {
		return nil, nil, errors.New("glossary_curate_invalid_json")
	}
	if !strings.HasPrefix(cleaned, "[") {
		extracted, ok := extractSingleTopLevelJSONArray(cleaned)
		if !ok {
			return nil, nil, errors.New("glossary_curate_invalid_json")
		}
		cleaned = extracted
	}
	var parsed []struct {
		ID           int64    `json:"id"`
		Action       string   `json:"action"`
		Translation  string   `json:"translation"`
		KeepOriginal bool     `json:"keep_original"`
		Confidence   *float64 `json:"confidence"`
	}
	if err := json.Unmarshal([]byte(cleaned), &parsed); err != nil {
		return nil, nil, errors.New("glossary_curate_invalid_json")
	}
	var updates []store.ActiveAuditUpdateItem
	var rejectIDs []int64
	seen := make(map[int64]bool, len(parsed))
	for _, it := range parsed {
		if !validIDs[it.ID] || seen[it.ID] {
			continue
		}
		action := strings.ToLower(strings.TrimSpace(it.Action))
		switch action {
		case "update":
			conf := 0.9
			if it.Confidence != nil {
				conf = *it.Confidence
			}
			if conf < 0 || conf > 1 {
				return nil, nil, errors.New("glossary_curate_invalid_json")
			}
			trans := strings.TrimSpace(it.Translation)
			if it.KeepOriginal {
				trans = ""
			} else if trans == "" {
				continue
			}
			seen[it.ID] = true
			updates = append(updates, store.ActiveAuditUpdateItem{
				ID:           it.ID,
				Translation:  trans,
				KeepOriginal: it.KeepOriginal,
				Confidence:   conf,
			})
		case "reject":
			seen[it.ID] = true
			rejectIDs = append(rejectIDs, it.ID)
		case "keep":
			seen[it.ID] = true
		}
	}
	return updates, rejectIDs, nil
}

func parsePendingReviewJSON(raw string, validIDs map[int64]bool) ([]store.PendingReviewAdoptItem, []int64, error) {
	cleaned := stripCodeFences(strings.TrimSpace(raw))
	if cleaned == "" {
		return nil, nil, errors.New("glossary_curate_invalid_json")
	}
	if !strings.HasPrefix(cleaned, "[") {
		extracted, ok := extractSingleTopLevelJSONArray(cleaned)
		if !ok {
			return nil, nil, errors.New("glossary_curate_invalid_json")
		}
		cleaned = extracted
	}
	var parsed []struct {
		ID           int64    `json:"id"`
		Action       string   `json:"action"`
		Translation  string   `json:"translation"`
		KeepOriginal bool     `json:"keep_original"`
		Confidence   *float64 `json:"confidence"`
	}
	if err := json.Unmarshal([]byte(cleaned), &parsed); err != nil {
		return nil, nil, errors.New("glossary_curate_invalid_json")
	}
	var adopt []store.PendingReviewAdoptItem
	var rejectIDs []int64
	seen := make(map[int64]bool, len(parsed))
	for _, it := range parsed {
		if !validIDs[it.ID] || seen[it.ID] {
			continue
		}
		action := strings.ToLower(strings.TrimSpace(it.Action))
		switch action {
		case "adopt":
			conf := 0.9
			if it.Confidence != nil {
				conf = *it.Confidence
			}
			if conf < 0 || conf > 1 {
				return nil, nil, errors.New("glossary_curate_invalid_json")
			}
			trans := strings.TrimSpace(it.Translation)
			if it.KeepOriginal {
				trans = ""
			}
			seen[it.ID] = true
			adopt = append(adopt, store.PendingReviewAdoptItem{
				ID:           it.ID,
				Translation:  trans,
				KeepOriginal: it.KeepOriginal,
				Confidence:   conf,
			})
		case "reject":
			seen[it.ID] = true
			rejectIDs = append(rejectIDs, it.ID)
		}
	}
	return adopt, rejectIDs, nil
}

func parseCurateJSON(raw string) ([]store.CurateItemDecision, error) {
	cleaned := stripCodeFences(strings.TrimSpace(raw))
	if cleaned == "" {
		return nil, errors.New("glossary_curate_invalid_json")
	}
	if !strings.HasPrefix(cleaned, "[") {
		extracted, ok := extractSingleTopLevelJSONArray(cleaned)
		if !ok {
			return nil, errors.New("glossary_curate_invalid_json")
		}
		cleaned = extracted
	}
	var parsed []struct {
		EN           string   `json:"en"`
		Translation  string   `json:"translation"`
		KeepOriginal bool     `json:"keep_original"`
		Reject       bool     `json:"reject"`
		Confidence   *float64 `json:"confidence"`
		Inconsistent []string `json:"inconsistent_translations"`
	}
	if err := json.Unmarshal([]byte(cleaned), &parsed); err != nil {
		return nil, errors.New("glossary_curate_invalid_json")
	}
	out := make([]store.CurateItemDecision, 0, len(parsed))
	for _, it := range parsed {
		if it.Reject {
			continue
		}
		en := strings.TrimSpace(it.EN)
		if en == "" {
			continue
		}
		if !it.KeepOriginal && strings.TrimSpace(it.Translation) == "" {
			continue
		}
		conf := 0.5
		if it.Confidence != nil {
			conf = *it.Confidence
		}
		if conf < 0 || conf > 1 {
			return nil, errors.New("glossary_curate_invalid_json")
		}
		out = append(out, store.CurateItemDecision{
			EN:           en,
			Translation:  strings.TrimSpace(it.Translation),
			KeepOriginal: it.KeepOriginal,
			Confidence:   conf,
			Inconsistent: it.Inconsistent,
		})
	}
	return out, nil
}
