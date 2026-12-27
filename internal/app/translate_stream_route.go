package app

import (
	"context"
	"errors"
	"log/slog"
	"sync"

	"github.com/shusfun/mistral/internal/store"
)

func (sr *streamRunner) executeGroupFrom(ctx context.Context, g *streamSegGroup, startRouteIdx, prio int, place **priorityWaiter, rw *routeWaiter, segStat *segmentStatTracker, matchedGlossary []store.GlossaryEntry, segSuffix string, initErr error, initChannel, initRouteID, initModel, initFallback string) streamTranslateResult {
	seg := g.leader
	res := streamTranslateResult{fallbackReason: initFallback}
	bestErr := initErr
	bestChannel := initChannel
	bestRouteID := initRouteID
	bestModel := initModel
	triedFastlaneIdx := -1
	recordCandidate := func(ch, routeID, model string, err error) {
		if err == nil {
			return
		}
		if routeErrorPriority(err) > routeErrorPriority(bestErr) {
			bestErr = err
			bestChannel = ch
			bestRouteID = routeID
			bestModel = model
		}
	}

	// Cold-start viewport fast path: while local (first route) is loading, viewport segments (priority 0) try next available cloud route first.
	if startRouteIdx == 0 && sr.localIsFirst && sr.cfg.ColdStartFastlane && prio == 0 && sr.firstCloudIdx >= 0 {
		localCurrentlyReady := sr.isLocalImmediatelyReady
		if !localCurrentlyReady {
			if ch := sr.getLocalReadyCh(); ch != nil {
				select {
				case <-ch:
					localCurrentlyReady = sr.getLocalErr() == nil
				default:
				}
			}
		}
		if !localCurrentlyReady {
			for ci := sr.firstCloudIdx; ci < len(sr.routes); ci++ {
				rt := sr.routes[ci]
				if rt.kind == "local" {
					continue
				}
				cTr, cDetected, cErr := sr.runCloudRoute(ctx, rt, seg, prio, rw, matchedGlossary, segStat)
				if cErr == nil {
					segStat.ok(rt.id, rt.model)
					if rt.kind != "deepl" && len(matchedGlossary) > 0 {
						if missed := countGlossaryMisses(cTr, matchedGlossary); missed > 0 {
							segStat.termMissed(rt.id, rt.model, missed)
						}
					}
					scopeUsed := rt.scope
					if rt.kind != "deepl" && segSuffix != "" {
						scopeUsed = rt.scope + segSuffix
					}
					res = streamTranslateResult{
						tr:                 cTr,
						channel:            "cloud",
						routeID:            rt.id,
						modelName:          rt.model,
						scopeUsed:          scopeUsed,
						detectedSourceLang: cDetected,
						fallbackReason:     "cold_start_viewport",
					}
					return res
				}
				segStat.fail(rt.id, rt.model, cErr)
				triedFastlaneIdx = ci
				recordCandidate("cloud", rt.id, rt.model, cErr)
				if cErr.Error() != "route_unavailable" {
					break
				}
			}
		}
	}

	for ri := startRouteIdx; ri < len(sr.routes); ri++ {
		rt := sr.routes[ri]
		if ctx.Err() != nil {
			res.err = errors.New("cancelled")
			res.channel = bestChannel
			res.routeID = bestRouteID
			return res
		}
		if ri == triedFastlaneIdx {
			continue
		}
		if rt.kind == "local" {
			lTr, _, lErr := sr.runLocal(ctx, seg, place, rw, segStat)
			if lErr == nil {
				segStat.ok("local", rt.model)
				res = streamTranslateResult{
					tr:             lTr,
					channel:        "local",
					routeID:        "local",
					modelName:      rt.model,
					scopeUsed:      rt.scope,
					fallbackReason: res.fallbackReason,
				}
				return res
			}
			segStat.fail("local", rt.model, lErr)
			if res.fallbackReason == "" && ri == 0 {
				res.fallbackReason = lErr.Error()
			}
			recordCandidate("local", "local", rt.model, lErr)
			continue
		}
		cTr, cDetected, cErr := sr.runCloudRoute(ctx, rt, seg, prio, rw, matchedGlossary, segStat)
		if cErr == nil {
			segStat.ok(rt.id, rt.model)
			if rt.kind != "deepl" && len(matchedGlossary) > 0 {
				if missed := countGlossaryMisses(cTr, matchedGlossary); missed > 0 {
					segStat.termMissed(rt.id, rt.model, missed)
				}
			}
			scopeUsed := rt.scope
			if rt.kind != "deepl" && segSuffix != "" {
				scopeUsed = rt.scope + segSuffix
			}
			res = streamTranslateResult{
				tr:                 cTr,
				channel:            "cloud",
				routeID:            rt.id,
				modelName:          rt.model,
				scopeUsed:          scopeUsed,
				detectedSourceLang: cDetected,
				fallbackReason:     res.fallbackReason,
			}
			return res
		}
		segStat.fail(rt.id, rt.model, cErr)
		if res.fallbackReason == "" && ri == 0 {
			res.fallbackReason = cErr.Error()
		}
		recordCandidate("cloud", rt.id, rt.model, cErr)
	}
	if bestErr == nil {
		bestErr = errors.New("no_available_route")
	}
	segStat.giveUp(bestRouteID, bestModel, bestErr)
	res.err = bestErr
	res.channel = bestChannel
	res.routeID = bestRouteID
	res.retryAfterSecs = routeRetryAfterSeconds(sr.root, bestRouteID, res.err)
	return res
}

func (sr *streamRunner) executeGroup(ctx context.Context, g *streamSegGroup, place **priorityWaiter, rw *routeWaiter) streamTranslateResult {
	segStat := sr.root.newSegmentStat(sr.r, g.leader.Source, len(g.members))
	meta := sr.metaByIdx[g.leader.Index]
	return sr.executeGroupFrom(ctx, g, 0, g.leader.Priority, place, rw, segStat, meta.glossaryMatches, meta.glossaryDigest, nil, "", "", "", "")
}

func (sr *streamRunner) finishInflight(flightKey string, call *inflightTranslation, res streamTranslateResult) {
	call.result = res
	sr.inflight.mu.Lock()
	if sr.inflight.calls[flightKey] == call {
		delete(sr.inflight.calls, flightKey)
		sr.inflight.mu.Unlock()
		sr.root.markLiveDirty()
	} else {
		sr.inflight.mu.Unlock()
	}
	close(call.done)
}

func (sr *streamRunner) emitGroupResult(g *streamSegGroup, res streamTranslateResult) {
	if sr.streamCtx.Err() != nil {
		return
	}
	if res.err == nil && res.tr != "" {
		if sr.st != nil && res.scopeUsed != "" {
			_ = sr.st.EnqueueModelCache([]store.ModelCacheEntry{{
				Source:      g.leader.Source,
				Translation: res.tr,
				SourceLang:  sr.srcLang,
				TargetLang:  sr.tgtLang,
				Channel:     res.channel,
				Scope:       res.scopeUsed,
			}})
		}
		sr.countMu.Lock()
		sr.completedCount += len(g.members)
		if sr.detectedSourceLang == "" && res.detectedSourceLang != "" {
			sr.detectedSourceLang = res.detectedSourceLang
		}
		sr.countMu.Unlock()
		for _, m := range g.members {
			ev := map[string]any{
				"type":        "segment",
				"index":       m.Index,
				"translation": res.tr,
				"channel":     res.channel,
				"route_id":    res.routeID,
				"model":       res.modelName,
			}
			if res.detectedSourceLang != "" {
				ev["detected_source_lang"] = res.detectedSourceLang
			}
			if res.fallbackReason != "" {
				ev["fallback_reason"] = res.fallbackReason
			}
			_ = sr.sendEvent(ev)
		}
		return
	}
	errCode := "translation_failed"
	if res.err != nil {
		errCode = res.err.Error()
	}
	sr.countMu.Lock()
	sr.failedCount += len(g.members)
	sr.countMu.Unlock()
	for _, m := range g.members {
		slog.Warn("translation.stage", "traceId", traceRoot(sr.trace), "phase", "translate.segment", "outcome", "failed", "index", m.Index, "channel", res.channel, "route_id", res.routeID, "error", errCode, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
		ev := map[string]any{
			"type":  "segment",
			"index": m.Index,
			"error": errCode,
		}
		if res.routeID != "" {
			ev["route_id"] = res.routeID
		}
		if res.retryAfterSecs > 0 {
			ev["retry_after_seconds"] = res.retryAfterSecs
		}
		_ = sr.sendEvent(ev)
	}
}

// waitInflightAndEmit waits on an inflight translation on behalf of this stream and emits the result or detaches on disconnect.
func (sr *streamRunner) waitInflightAndEmit(g *streamSegGroup, flightKey string, call *inflightTranslation) {
	var res streamTranslateResult
	select {
	case <-call.done:
		res = call.result
	case <-sr.streamCtx.Done():
		select {
		case <-sr.preemptCh:
			sr.cancelledByPreempt.Store(true)
		default:
		}
		// Same lock order as the join path (table -> call): once the last waiter leaves,
		// the call is unlinked before cancel so no new waiter can attach to a cancelled flight.
		sr.inflight.mu.Lock()
		call.mu.Lock()
		call.waiters--
		lastWaiter := call.waiters == 0
		wasCoalesced := call.waiters >= 1
		call.mu.Unlock()
		deleted := false
		if lastWaiter && sr.inflight.calls[flightKey] == call {
			delete(sr.inflight.calls, flightKey)
			deleted = true
		}
		sr.inflight.mu.Unlock()
		if deleted || wasCoalesced {
			sr.root.markLiveDirty()
		}
		if lastWaiter {
			call.cancel()
		}
		return
	}
	sr.emitGroupResult(g, res)
}

func (sr *streamRunner) dispatchNonBatchGroups(groups []*streamSegGroup, places []*priorityWaiter, routeWaiters []*routeWaiter, registerStreamPlaces func(), wg *sync.WaitGroup) {
	registerStreamPlaces()
	for i, g := range groups {
		g := g
		place := places[i]
		rw := routeWaiters[i]
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() {
				if place != nil && sr.localSem != nil {
					sr.localSem.cancel(place)
				}
			}()
			if sr.streamCtx.Err() != nil {
				return
			}

			flightKey := g.key
			if sr.coldViewportCloud && g.leader.Priority == 0 {
				flightKey += "\x00fast"
			}

			sr.inflight.mu.Lock()
			call, exists := sr.inflight.calls[flightKey]
			if exists {
				call.mu.Lock()
				call.waiters++
				call.mu.Unlock()
				sr.inflight.mu.Unlock()
				sr.root.markLiveDirty()
				// Release our unused pre-reserved local slot while waiting on the in-flight leader.
				if place != nil && sr.localSem != nil {
					sr.localSem.cancel(place)
					place = nil
				}
			} else {
				flightCtx, flightCancel := context.WithCancel(context.Background())
				call = &inflightTranslation{
					waiters: 1,
					done:    make(chan struct{}),
					cancel:  flightCancel,
				}
				sr.inflight.calls[flightKey] = call
				sr.inflight.mu.Unlock()
				sr.root.markLiveDirty()

				leaderPlace := place
				place = nil
				sr.flightWG.Add(1)
				go func() {
					defer sr.flightWG.Done()
					defer flightCancel()
					res := sr.executeGroup(flightCtx, g, &leaderPlace, rw)
					if leaderPlace != nil && sr.localSem != nil {
						sr.localSem.cancel(leaderPlace)
					}
					sr.finishInflight(flightKey, call, res)
				}()
			}

			sr.waitInflightAndEmit(g, flightKey, call)
		}()
	}
}
