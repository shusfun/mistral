package app

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

type streamSegGroup struct {
	leader  StreamSegmentInput
	members []StreamSegmentInput
	key     string
}

type streamRunner struct {
	root      *App
	r         *http.Request
	cfg       Config
	srcLang   string
	tgtLang   string
	trace     string
	flightWG  *sync.WaitGroup
	streamCtx context.Context
	preemptCh <-chan struct{}
	routes    []routeEntry
	target    *App
	st        *store.Store
	br        *breakerRegistry
	localSem  *prioritySemaphore
	metaByIdx map[int]segmentMeta
	inflight  *appInflightTable
	sendEvent func(map[string]any) bool

	hasLocalRoute           bool
	hasCloudRoute           bool
	localIsFirst            bool
	firstCloudIdx           int
	isLocalImmediatelyReady bool
	localActiveEager        bool
	coldViewportCloud       bool

	localReadyMu  sync.Mutex
	localReadyCh  chan struct{}
	localStarted  bool
	localErrMu    sync.RWMutex
	localStartErr error

	countMu            sync.Mutex
	completedCount     int
	failedCount        int
	detectedSourceLang string
	cancelledByPreempt atomic.Bool
}

func (sr *streamRunner) getLocalErr() error {
	sr.localErrMu.RLock()
	defer sr.localErrMu.RUnlock()
	return sr.localStartErr
}

func (sr *streamRunner) setLocalErr(e error) {
	sr.localErrMu.Lock()
	sr.localStartErr = e
	sr.localErrMu.Unlock()
}

func (sr *streamRunner) getLocalReadyCh() chan struct{} {
	sr.localReadyMu.Lock()
	ch := sr.localReadyCh
	sr.localReadyMu.Unlock()
	return ch
}

func (sr *streamRunner) ensureLocalStarted() chan struct{} {
	sr.localReadyMu.Lock()
	if sr.localStarted {
		ch := sr.localReadyCh
		sr.localReadyMu.Unlock()
		return ch
	}
	sr.localStarted = true
	ch := make(chan struct{})
	sr.localReadyCh = ch
	sr.localReadyMu.Unlock()

	if sr.target == nil {
		sr.setLocalErr(errors.New("deployment_unknown"))
		close(ch)
		return ch
	}
	if sr.target.isEngineReady() {
		close(ch)
		return ch
	}
	sr.target.mu.Lock()
	autoStart := sr.target.config.AutoStart
	sr.target.mu.Unlock()
	if !autoStart && sr.target.stateSnapshot().State == "stopped" {
		sr.setLocalErr(errors.New("runtime_stopped"))
		close(ch)
		return ch
	}
	warmState := sr.target.triggerAsyncWarmup(sr.trace)
	snap := sr.target.stateSnapshot()
	if warmState == "cooldown" {
		sr.setLocalErr(errors.New("runtime_cooldown"))
		close(ch)
		return ch
	}
	if warmState != "running" && warmState != "loading" {
		sr.setLocalErr(errors.New(warmState))
		close(ch)
		return ch
	}
	var elapsedMs int64
	if snap.StartedAt != nil {
		elapsedMs = time.Since(*snap.StartedAt).Milliseconds()
	}
	_ = sr.sendEvent(map[string]any{
		"type":         "stage",
		"state":        "loading",
		"stage":        snap.Stage,
		"elapsed_ms":   elapsedMs,
		"estimated_ms": snap.EstimatedMs,
	})
	sr.flightWG.Add(1)
	go func() {
		defer sr.flightWG.Done()
		defer close(ch)
		err := sr.target.ensureEngine(sr.streamCtx, sr.trace)
		if err != nil {
			sr.setLocalErr(err)
		}
	}()
	if !sr.hasCloudRoute {
		go func() {
			ticker := time.NewTicker(time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ch:
					return
				case <-sr.streamCtx.Done():
					return
				case <-ticker.C:
					sn := sr.target.stateSnapshot()
					var el int64
					if sn.StartedAt != nil {
						el = time.Since(*sn.StartedAt).Milliseconds()
					}
					_ = sr.sendEvent(map[string]any{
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
	return ch
}

func (sr *streamRunner) runCloudRoute(ctx context.Context, rt routeEntry, seg StreamSegmentInput, prio int, rw *routeWaiter, matchedGlossary []store.GlossaryEntry, segStat *segmentStatTracker) (string, string, error) {
	ok, isProbe := sr.br.allow(rt.id)
	if !ok {
		return "", "", errors.New("route_unavailable")
	}
	chLim := sr.root.ensureChannelLimiter(rt.id)
	chSem := chLim.sem
	w := chSem.reserve(prio)
	if rw != nil {
		rw.set(chSem, w)
	}
	if err := chSem.wait(ctx, w); err != nil {
		if isProbe {
			sr.br.releaseProbe(rt.id)
		}
		if rw != nil {
			rw.set(nil, nil)
		}
		return "", "", errors.New("cancelled")
	}
	defer func() {
		if rw != nil {
			rw.set(nil, nil)
		}
		chSem.release()
	}()
	callStarted := time.Now()
	tr, _, detectedLang, callsMade, err := sr.root.translateViaChannelWithGlossaryCalls(ctx, rt.channel, "", seg.Source, sr.tgtLang, sr.trace, matchedGlossary)
	callElapsed := time.Since(callStarted)
	if segStat != nil && callsMade > 0 {
		segStat.req(rt.id, rt.model, callsMade)
	}
	if err != nil {
		if isPermanentRouteError(err) {
			sr.br.recordPermanentDetail(rt.id, err.Error(), routeErrorDetail(err, rt.channel.APIKey))
		} else if isTransientRouteError(err) {
			sr.br.recordTransientDetail(rt.id, err.Error(), routeErrorDetail(err, rt.channel.APIKey), routeErrorRetryAfter(err))
			if isAdaptiveBackoffError(err) && chLim.recordBackoff(sr.br.cooldownUntil(rt.id)) {
				sr.root.notifyEventSubscribers()
			}
		} else if isProbe {
			sr.br.releaseProbe(rt.id)
		}
		return "", "", err
	}
	sr.br.recordSuccessLatency(rt.id, callElapsed)
	if chLim.recordSuccess() {
		sr.root.notifyEventSubscribers()
	}
	return tr, detectedLang, nil
}

func (sr *streamRunner) runLocal(ctx context.Context, seg StreamSegmentInput, place **priorityWaiter, rw *routeWaiter, segStat *segmentStatTracker) (string, string, error) {
	if sr.target != nil && !sr.localActiveEager {
		sr.target.mu.Lock()
		sr.target.state.Active++
		sr.target.lastUse = time.Now()
		sr.target.mu.Unlock()
		defer func() {
			sr.target.mu.Lock()
			sr.target.state.Active--
			sr.target.lastUse = time.Now()
			sr.target.mu.Unlock()
		}()
	}
	readyCh := sr.ensureLocalStarted()
	select {
	case <-readyCh:
	case <-ctx.Done():
		return "", "", errors.New("cancelled")
	}
	if err := sr.getLocalErr(); err != nil {
		return "", "", err
	}
	w := *place
	*place = nil
	if w == nil {
		w = sr.localSem.reserve(seg.Priority)
	}
	if rw != nil {
		rw.set(sr.localSem, w)
	}
	if err := sr.localSem.wait(ctx, w); err != nil {
		if rw != nil {
			rw.set(nil, nil)
		}
		return "", "", errors.New("cancelled")
	}
	defer func() {
		if rw != nil {
			rw.set(nil, nil)
		}
		sr.localSem.release()
	}()

	sr.target.mu.Lock()
	proc := sr.target.engine
	modelName := sr.target.config.Model
	running := proc != nil && sr.target.state.State == "running"
	if running {
		sr.target.state.Requests++
		sr.target.lastUse = time.Now()
	}
	sr.target.mu.Unlock()
	if !running {
		return "", "", errors.New("engine_exited")
	}
	if segStat != nil {
		segStat.req("local", modelName, 1)
	}
	localStarted := time.Now()
	out, err := sr.root.translateChatWithSplit(ctx, "local", proc.target+"/v1/chat/completions", "", proc.modelID, modelName, seg.Source, sr.tgtLang, sr.trace)
	if err != nil && err.Error() == "engine_inference_failed" {
		// The runtime restarts its engine after an internal fault and fails everything in flight; one retry rides that out.
		select {
		case <-time.After(localRetryDelay):
		case <-ctx.Done():
			return "", "", errors.New("cancelled")
		}
		slog.Warn("translation.stage", "traceId", traceRoot(sr.trace), "phase", "translate.segment", "outcome", "retry", "index", seg.Index, "channel", "local", "route_id", "local", "error", "engine_inference_failed", "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
		if segStat != nil {
			segStat.req("local", modelName, 1)
		}
		localStarted = time.Now()
		out, err = sr.root.translateChatWithSplit(ctx, "local", proc.target+"/v1/chat/completions", "", proc.modelID, modelName, seg.Source, sr.tgtLang, sr.trace)
	}
	if err == nil {
		sr.br.recordSuccessLatency("local", time.Since(localStarted))
	}
	return out, modelName, err
}
