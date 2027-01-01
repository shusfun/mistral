package app

import (
	"strings"
	"unicode/utf8"
)

type StreamSegmentInput struct {
	Index    int    `json:"index"`
	Source   string `json:"source"`
	Priority int    `json:"priority"`
}

type StreamTranslateRequest struct {
	Segments   []StreamSegmentInput `json:"segments"`
	SourceLang string               `json:"source_lang"`
	TargetLang string               `json:"target_lang"`
	Domain     string               `json:"domain"`
	Routing    string               `json:"routing,omitempty"`
	Model      string               `json:"model,omitempty"`
	TabID      int                  `json:"tab_id,omitempty"`
	SessionID  string               `json:"session_id,omitempty"`
	StreamID   string               `json:"stream_id,omitempty"`
}

func (a *App) validateTranslateStreamRequest(req *StreamTranslateRequest) (int, string, Config, map[int]bool, string, string, string) {
	root := a.root()
	if len(req.Segments) == 0 {
		return 400, "translation_input_empty", Config{}, nil, "", "", ""
	}
	seenIdx := make(map[int]bool, len(req.Segments))
	verbatimIdx := make(map[int]bool)
	translatableCount := 0
	totalRunes := 0
	for i := range req.Segments {
		seg := &req.Segments[i]
		if seg.Index < 0 {
			return 400, "invalid_segment_index", Config{}, nil, "", "", ""
		}
		if seenIdx[seg.Index] {
			return 400, "duplicate_segment_index", Config{}, nil, "", "", ""
		}
		seenIdx[seg.Index] = true
		if strings.TrimSpace(seg.Source) == "" {
			return 400, "translation_input_empty", Config{}, nil, "", "", ""
		}
		seg.Priority = clampPriority(seg.Priority)
		// ADR 0013: verbatim fenced code blocks are never routed, billed, or cached, so exclude them from C4 limits.
		if isVerbatimFencedCode(seg.Source) {
			verbatimIdx[seg.Index] = true
			continue
		}
		translatableCount++
		segRunes := utf8.RuneCountInString(seg.Source)
		if segRunes > maxTranslationSegmentChars {
			return 400, "translation_segment_too_long", Config{}, nil, "", "", ""
		}
		totalRunes += segRunes
	}
	if translatableCount > maxTranslationSegments {
		return 400, "translation_too_many_segments", Config{}, nil, "", "", ""
	}
	if totalRunes > maxTranslationTotalChars {
		return 400, "translation_total_too_long", Config{}, nil, "", "", ""
	}
	if req.StreamID != "" && !validStreamID(req.StreamID) {
		return 400, "invalid_stream_id", Config{}, nil, "", "", ""
	}

	root.mu.Lock()
	cfg := root.config
	root.mu.Unlock()

	if explicitModel := strings.TrimSpace(req.Model); explicitModel != "" {
		if _, err := root.resolveDeployment(explicitModel); err != nil {
			return 404, "deployment_unknown", Config{}, nil, "", "", ""
		}
	}

	routing := strings.TrimSpace(req.Routing)
	if routing != "" && routing != "local-first" && routing != "local-only" && routing != "cloud-only" && routing != "auto" {
		return 400, "invalid_routing", Config{}, nil, "", "", ""
	}
	if routing == "local-only" && !isLocalRouteEnabled(cfg) {
		return 503, "local_route_disabled", Config{}, nil, "", "", ""
	}

	srcLang := NormalizeRuleLang(req.SourceLang)
	tgtLang := NormalizeRuleLang(req.TargetLang)
	if tgtLang == "auto" || tgtLang == "*" {
		if cfg.DefaultTargetLang != "" {
			tgtLang = NormalizeRuleLang(cfg.DefaultTargetLang)
		} else {
			tgtLang = "zh-CN"
		}
	}
	return 0, "", cfg, verbatimIdx, srcLang, tgtLang, routing
}
