package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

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
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20))
	if err := dec.Decode(&req); err != nil {
		fail(w, 400, "invalid_json")
		return
	}
	if len(req.Items) == 0 || len(req.Items) > 512 {
		fail(w, 400, "translation_input_limit")
		return
	}
	for i := range req.Items {
		if strings.TrimSpace(req.Items[i].Source) == "" || len(req.Items[i].Source) > 24000 {
			fail(w, 400, "translation_input_limit")
			return
		}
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

	root.mu.Lock()
	routing := strings.TrimSpace(req.Routing)
	if routing == "" {
		routing = root.config.TranslateRouting
	}
	if routing == "" {
		routing = "local-first"
	}
	root.mu.Unlock()
	if routing != "local-first" && routing != "local-only" && routing != "cloud-only" {
		fail(w, 400, "invalid_routing")
		return
	}

	st := root.ensureTranslationStore()
	if st == nil {
		fail(w, 500, "storage_unavailable")
		return
	}

	prefScope, fallScope, _, _, target := root.resolveScopes(routing, req.Model)
	res, err := st.LookupBatch(r.Context(), req.Items, store.LookupOptions{
		PreferredScope: prefScope,
		FallbackScope:  fallScope,
		DictionaryOnly: req.DictionaryOnly,
	})
	if err != nil {
		fail(w, 500, err.Error())
		return
	}

	runtimeState := "stopped"
	if target != nil {
		runtimeState = target.stateSnapshot().State
	}
	warmupAllowed := req.Warmup == nil || *req.Warmup
	if res.Hits < len(req.Items) && warmupAllowed && routing != "cloud-only" && target != nil {
		target.mu.Lock()
		autoStart := target.config.AutoStart
		target.mu.Unlock()
		if autoStart {
			runtimeState = target.triggerAsyncWarmup(trace)
		}
	}

	slog.Info(
		"translation.stage",
		"traceId", traceRoot(trace),
		"phase", "translate.lookup",
		"outcome", "success",
		"items", len(req.Items),
		"hits", res.Hits,
		"runtimeState", runtimeState,
		"durationMs", time.Since(started).Milliseconds(),
		"code.file.path", "internal/app/translate_lookup.go",
		"code.function.name", "translateLookup",
	)

	writeJSON(w, 200, map[string]any{
		"translations":      res.Translations,
		"sources":           res.Sources,
		"hits":              res.Hits,
		"runtime_state":     runtimeState,
		"extension_version": root.ExtensionBundleVersion(),
	})
}

type ndjsonEmitter struct {
	mu sync.Mutex
	w  http.ResponseWriter
}

func (e *ndjsonEmitter) send(payload map[string]any) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	b, err := json.Marshal(payload)
	if err != nil {
		return false
	}
	b = append(b, '\n')
	if _, err := e.w.Write(b); err != nil {
		return false
	}
	if f, ok := e.w.(http.Flusher); ok {
		f.Flush()
	}
	return true
}

func (a *App) emitCachedStreamSegments(
	ctx context.Context,
	st *store.Store,
	segments []StreamSegmentInput,
	srcLang, tgtLang, domain, prefScope, fallScope string,
	emitter *ndjsonEmitter,
) ([]StreamSegmentInput, int) {
	if st == nil {
		return append([]StreamSegmentInput(nil), segments...), 0
	}
	lookupItems := make([]store.LookupItem, len(segments))
	for i, seg := range segments {
		lookupItems[i] = store.LookupItem{
			Source:     seg.Source,
			SourceLang: srcLang,
			TargetLang: tgtLang,
			Domain:     domain,
		}
	}
	cached, err := st.LookupBatch(ctx, lookupItems, store.LookupOptions{
		PreferredScope: prefScope,
		FallbackScope:  fallScope,
	})
	if err != nil {
		return append([]StreamSegmentInput(nil), segments...), 0
	}
	pending := make([]StreamSegmentInput, 0, len(segments))
	hits := 0
	for i, seg := range segments {
		if cached.Translations[i] != nil {
			hits++
			_ = emitter.send(map[string]any{
				"type":        "segment",
				"index":       seg.Index,
				"translation": *cached.Translations[i],
				"channel":     "cache",
				"source_kind": cached.Sources[i],
			})
		} else {
			pending = append(pending, seg)
		}
	}
	return pending, hits
}

func startStreamLocalWarmup(
	streamCtx context.Context,
	target *App,
	routing, trace string,
	cloudReady bool,
	emitter *ndjsonEmitter,
) (readyCh chan struct{}, immediatelyReady bool, getErr func() error) {
	readyCh = make(chan struct{})
	var localStartErr error
	var localErrMu sync.RWMutex
	getErr = func() error {
		localErrMu.RLock()
		defer localErrMu.RUnlock()
		return localStartErr
	}
	setErr := func(e error) {
		localErrMu.Lock()
		localStartErr = e
		localErrMu.Unlock()
	}

	if routing == "cloud-only" {
		close(readyCh)
		return readyCh, false, getErr
	}
	if target == nil {
		setErr(errors.New("deployment_unknown"))
		close(readyCh)
		return readyCh, false, getErr
	}
	if target.isEngineReady() {
		close(readyCh)
		return readyCh, true, getErr
	}
	target.mu.Lock()
	autoStart := target.config.AutoStart
	target.mu.Unlock()
	if !autoStart && target.stateSnapshot().State == "stopped" {
		setErr(errors.New("runtime_stopped"))
		close(readyCh)
		return readyCh, false, getErr
	}
	warmState := target.triggerAsyncWarmup(trace)
	snap := target.stateSnapshot()
	if warmState == "cooldown" {
		setErr(errors.New("runtime_cooldown"))
		close(readyCh)
		return readyCh, false, getErr
	}
	if warmState != "running" && warmState != "loading" {
		setErr(errors.New(warmState))
		close(readyCh)
		return readyCh, false, getErr
	}
	var elapsedMs int64
	if snap.StartedAt != nil {
		elapsedMs = time.Since(*snap.StartedAt).Milliseconds()
	}
	_ = emitter.send(map[string]any{
		"type":         "stage",
		"state":        "loading",
		"stage":        snap.Stage,
		"elapsed_ms":   elapsedMs,
		"estimated_ms": snap.EstimatedMs,
	})
	go func() {
		defer close(readyCh)
		if err := target.ensureEngine(streamCtx, trace); err != nil {
			setErr(err)
		}
	}()
	if routing == "local-only" || !cloudReady {
		go func() {
			ticker := time.NewTicker(time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-readyCh:
					return
				case <-streamCtx.Done():
					return
				case <-ticker.C:
					sn := target.stateSnapshot()
					var el int64
					if sn.StartedAt != nil {
						el = time.Since(*sn.StartedAt).Milliseconds()
					}
					_ = emitter.send(map[string]any{
						"type":         "stage",
						"state":        sn.State,
						"stage":        sn.Stage,
						"elapsed_ms":   el,
						"estimated_ms": sn.EstimatedMs,
					})
				}
			}
		}()
	}
	return readyCh, false, getErr
}
