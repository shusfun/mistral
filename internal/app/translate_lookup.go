package app

import (
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/store"
)

type BatchLookupRequest struct {
	Items          []store.LookupItem `json:"items"`
	Routing        string             `json:"routing,omitempty"`
	Model          string             `json:"model,omitempty"`
	DictionaryOnly bool               `json:"dictionary_only,omitempty"`
	Warmup         *bool              `json:"warmup,omitempty"`
}

func (a *App) translateLookup(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	trace := r.Header.Get("traceparent")
	started := time.Now()

	var req BatchLookupRequest
	if status, code := decodeCompat(w, r, 8<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if len(req.Items) == 0 {
		fail(w, 400, "translation_input_empty")
		return
	}
	if len(req.Items) > maxTranslationSegments {
		fail(w, 400, "translation_too_many_segments")
		return
	}
	totalRunes := 0
	for i := range req.Items {
		trimmed := strings.TrimSpace(req.Items[i].Source)
		if trimmed == "" {
			fail(w, 400, "translation_input_empty")
			return
		}
		segRunes := utf8.RuneCountInString(req.Items[i].Source)
		if segRunes > maxTranslationSegmentChars {
			fail(w, 400, "translation_segment_too_long")
			return
		}
		totalRunes += segRunes
		if strings.TrimSpace(req.Items[i].TargetLang) == "" {
			root.mu.Lock()
			defTgt := root.config.DefaultTargetLang
			root.mu.Unlock()
			if defTgt == "" {
				defTgt = "zh-CN"
			}
			req.Items[i].TargetLang = defTgt
		}
	}
	if totalRunes > maxTranslationTotalChars {
		fail(w, 400, "translation_total_too_long")
		return
	}

	if explicitModel := strings.TrimSpace(req.Model); explicitModel != "" {
		if _, err := root.resolveDeployment(explicitModel); err != nil {
			fail(w, 404, "deployment_unknown")
			return
		}
	}

	routing := strings.TrimSpace(req.Routing)
	if routing != "" && routing != "local-first" && routing != "local-only" && routing != "cloud-only" && routing != "auto" {
		fail(w, 400, "invalid_routing")
		return
	}

	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}

	root.mu.Lock()
	fallbackAny := root.config.CacheFallbackAny
	root.mu.Unlock()
	scopes, _, target := root.resolveRoutePlan(routing, req.Model)
	clientType := root.statsClientFromRequest(r).Type
	baseMatcher := getStaticTermMatcher(root.customProtectedTerms())

	glossaryStart := time.Now()
	metas := make([]segmentMeta, len(req.Items))
	itemScopes := make([][]string, len(req.Items))
	hasCustomScopes := false
	for i, it := range req.Items {
		m := root.computeSegmentMeta(it.TargetLang, it.Source, baseMatcher, false)
		metas[i] = m
		if m.glossaryDigest != "" {
			itemScopes[i] = itemScopesWithGlossarySuffix(scopes, m.glossaryDigest)
			hasCustomScopes = true
		}
	}
	glossaryMs := time.Since(glossaryStart).Milliseconds()

	dbStart := time.Now()
	lookupOpts := store.LookupOptions{
		Scopes:         scopes,
		FallbackAny:    fallbackAny,
		DictionaryOnly: req.DictionaryOnly,
		MinCacheTier:   root.minCacheTierForRouting(routing),
	}
	if hasCustomScopes {
		lookupOpts.ItemScopes = itemScopes
	}
	res, err := st.LookupBatch(r.Context(), req.Items, lookupOpts)
	dbLookupMs := time.Since(dbStart).Milliseconds()
	if err != nil {
		fail(w, 500, err.Error())
		return
	}

	// Segments that are only terms or identifiers are answered as written, without waking a model.
	keepsStart := time.Now()
	for i, item := range req.Items {
		if res.Translations[i] == nil {
			if keepsOriginalWithExtra(item.Source, baseMatcher, metas[i].extraKeepTerms) {
				kept := item.Source
				res.Translations[i] = &kept
				res.Sources[i] = "term"
				res.Hits++
			}
		}
	}
	keepsOriginalMs := time.Since(keepsStart).Milliseconds()

	runtimeState := "stopped"
	if target != nil {
		runtimeState = target.stateSnapshot().State
	}
	warmupAllowed := req.Warmup == nil || *req.Warmup
	if res.Hits < len(req.Items) && warmupAllowed && root.shouldWarmLocal(routing, target) {
		target.mu.Lock()
		autoStart := target.config.AutoStart
		target.mu.Unlock()
		if autoStart {
			runtimeState = target.triggerAsyncWarmup(trace)
		}
	}

	totalMs := time.Since(started).Milliseconds()
	logAttrs := []any{
		"traceId", traceRoot(trace),
		"phase", "translate.lookup",
		"outcome", "success",
		"clientType", clientType,
		"items", len(req.Items),
		"hits", res.Hits,
		"runtimeState", runtimeState,
		"glossaryMs", glossaryMs,
		"keepsOriginalMs", keepsOriginalMs,
		"dbLookupMs", dbLookupMs,
		"durationMs", totalMs,
		"code.file.path", "internal/app/translate_stream.go",
		"code.function.name", "translateLookup",
	}
	if totalMs >= 100 {
		slog.Warn("translation.stage", logAttrs...)
	} else {
		slog.Info("translation.stage", logAttrs...)
	}

	root.recordStatLookupBatch(r, req.Items, res)
	writeJSON(w, 200, map[string]any{
		"translations":      res.Translations,
		"sources":           res.Sources,
		"hits":              res.Hits,
		"runtime_state":     runtimeState,
		"extension_version": root.ExtensionBundleVersion(),
	})
}
