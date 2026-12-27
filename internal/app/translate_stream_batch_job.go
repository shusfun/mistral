package app

import (
	"errors"
	"log/slog"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

func (sr *streamRunner) runCloudBatchJob(bj streamBatchJobEntry, rt routeEntry) {
	job := bj.job
	chSem := bj.chLim.sem
	defer job.cancelCtx()
	if err := chSem.wait(bj.ctx, job.waiter); err != nil {
		if bj.isProbe {
			sr.br.releaseProbe(rt.id)
		}
		job.mu.Lock()
		job.dispatched = true
		job.sem = nil
		job.waiter = nil
		var remaining []*streamCloudBatchMember
		for _, m := range job.members {
			if !m.detached && !m.cancelled {
				m.rw.set(nil, nil)
				remaining = append(remaining, m)
			}
		}
		job.mu.Unlock()
		for _, m := range remaining {
			m.doneCh <- streamTranslateResult{err: errors.New("cancelled"), channel: "cloud", routeID: rt.id}
		}
		return
	}

	job.mu.Lock()
	job.dispatched = true
	job.sem = nil
	job.waiter = nil
	var active []*streamCloudBatchMember
	for _, m := range job.members {
		if !m.detached && !m.cancelled {
			m.rw.set(nil, nil)
			active = append(active, m)
		}
	}
	job.mu.Unlock()

	if len(active) == 0 {
		if bj.isProbe {
			sr.br.releaseProbe(rt.id)
		}
		chSem.release()
		return
	}

	if len(active) == 1 {
		m := active[0]
		callStarted := time.Now()
		tr, _, detectedLang, callsMade, err := sr.root.translateViaChannelWithGlossaryCalls(bj.ctx, rt.channel, "", m.g.leader.Source, sr.tgtLang, sr.trace, m.matchedGlossary)
		callElapsed := time.Since(callStarted)
		if callsMade > 0 {
			m.segStat.req(rt.id, rt.model, callsMade)
		}
		if err != nil {
			if isPermanentRouteError(err) {
				sr.br.recordPermanentDetail(rt.id, err.Error(), routeErrorDetail(err, rt.channel.APIKey))
			} else if isTransientRouteError(err) {
				sr.br.recordTransientDetail(rt.id, err.Error(), routeErrorDetail(err, rt.channel.APIKey), routeErrorRetryAfter(err))
				if isAdaptiveBackoffError(err) && bj.chLim.recordBackoff(sr.br.cooldownUntil(rt.id)) {
					sr.root.notifyEventSubscribers()
				}
			} else if bj.isProbe {
				sr.br.releaseProbe(rt.id)
			}
			chSem.release()
			m.segStat.fail(rt.id, rt.model, err)
			m.doneCh <- streamTranslateResult{err: err, channel: "cloud", routeID: rt.id, retryAfterSecs: routeRetryAfterSeconds(sr.root, rt.id, err)}
			return
		}
		sr.br.recordSuccessLatency(rt.id, callElapsed)
		if bj.chLim.recordSuccess() {
			sr.root.notifyEventSubscribers()
		}
		chSem.release()
		m.segStat.ok(rt.id, rt.model)
		if len(m.matchedGlossary) > 0 {
			if missed := countGlossaryMisses(tr, m.matchedGlossary); missed > 0 {
				m.segStat.termMissed(rt.id, rt.model, missed)
			}
		}
		scopeUsed := rt.scope
		if m.segSuffix != "" {
			scopeUsed = rt.scope + m.segSuffix
		}
		m.doneCh <- streamTranslateResult{
			tr:                 tr,
			channel:            "cloud",
			routeID:            rt.id,
			modelName:          rt.model,
			scopeUsed:          scopeUsed,
			detectedSourceLang: detectedLang,
		}
		return
	}

	sources := make([]string, len(active))
	glossaryLists := make([][]store.GlossaryEntry, len(active))
	for k, m := range active {
		sources[k] = m.g.leader.Source
		glossaryLists[k] = m.matchedGlossary
	}
	batchStarted := time.Now()
	bRes := sr.root.translateCloudBatchOpts(bj.ctx, rt.channel, "", sources, sr.tgtLang, sr.trace, glossaryLists, true, true)
	batchElapsed := time.Since(batchStarted)
	active[0].segStat.req(rt.id, rt.model, bRes.calls)
	if bRes.err != nil {
		if isPermanentRouteError(bRes.err) {
			sr.br.recordPermanentDetail(rt.id, bRes.err.Error(), routeErrorDetail(bRes.err, rt.channel.APIKey))
		} else if isTransientRouteError(bRes.err) {
			sr.br.recordTransientDetail(rt.id, bRes.err.Error(), routeErrorDetail(bRes.err, rt.channel.APIKey), routeErrorRetryAfter(bRes.err))
			if isAdaptiveBackoffError(bRes.err) && bj.chLim.recordBackoff(sr.br.cooldownUntil(rt.id)) {
				sr.root.notifyEventSubscribers()
			}
		} else if bj.isProbe {
			sr.br.releaseProbe(rt.id)
		}
		chSem.release()
		ra := routeRetryAfterSeconds(sr.root, rt.id, bRes.err)
		for _, m := range active {
			m.segStat.fail(rt.id, rt.model, bRes.err)
			m.doneCh <- streamTranslateResult{err: bRes.err, channel: "cloud", routeID: rt.id, retryAfterSecs: ra}
		}
		return
	}

	if bRes.parsed.wholeFailed {
		if bj.isProbe {
			sr.br.releaseProbe(rt.id)
		}
		chSem.release()
	} else {
		validCount := 0
		for k := range active {
			if bRes.parsed.valid[k] {
				validCount++
			}
		}
		sr.br.recordSuccessLatency(rt.id, batchElapsed)
		if bj.chLim.recordSuccessWeight(validCount) {
			sr.root.notifyEventSubscribers()
		}
		// Release the batch semaphore slot BEFORE launching single-segment retries to avoid deadlock when limit == 1.
		chSem.release()
	}

	sendSingleRetryResult := func(m *streamCloudBatchMember) error {
		return sr.sendBatchSingleRetry(rt, m)
	}

	if bRes.parsed.wholeFailed && bj.isProbe {
		// Avoid spawning N concurrent retries against a half-open route that just failed its batch probe:
		// retry serially and short-circuit remaining members to fallback routes on the first failure.
		var retryMembers []*streamCloudBatchMember
		for k, m := range active {
			if !bRes.parsed.valid[k] {
				slog.Warn("translation.stage", "traceId", traceRoot(sr.trace), "phase", "translate.batch_segment_retry", "outcome", "retry", "route_id", rt.id, "index", m.g.leader.Index, "reason", bRes.parsed.reasons[k], "serialProbeFallback", true, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
				retryMembers = append(retryMembers, m)
			}
		}
		if len(retryMembers) > 0 {
			sr.flightWG.Add(1)
			go func() {
				defer sr.flightWG.Done()
				var firstErr error
				var ra int
				for idx, m := range retryMembers {
					if firstErr != nil {
						m.segStat.fail(rt.id, rt.model, firstErr)
						m.doneCh <- streamTranslateResult{err: firstErr, channel: "cloud", routeID: rt.id, retryAfterSecs: ra}
						continue
					}
					if err := sendSingleRetryResult(m); err != nil {
						firstErr = err
						ra = routeRetryAfterSeconds(sr.root, rt.id, err)
						if idx+1 < len(retryMembers) {
							slog.Warn("translation.stage", "traceId", traceRoot(sr.trace), "phase", "translate.batch_probe_short_circuit", "outcome", "fallback", "route_id", rt.id, "remaining", len(retryMembers)-idx-1, "error", err.Error(), "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
						}
					}
				}
			}()
		}
		return
	}

	for k, m := range active {
		if bRes.parsed.valid[k] {
			tr := bRes.parsed.translations[k]
			m.segStat.ok(rt.id, rt.model)
			if len(m.matchedGlossary) > 0 {
				if missed := countGlossaryMisses(tr, m.matchedGlossary); missed > 0 {
					m.segStat.termMissed(rt.id, rt.model, missed)
				}
			}
			scopeUsed := rt.scope
			if m.segSuffix != "" {
				scopeUsed = rt.scope + m.segSuffix
			}
			m.doneCh <- streamTranslateResult{
				tr:        tr,
				channel:   "cloud",
				routeID:   rt.id,
				modelName: rt.model,
				scopeUsed: scopeUsed,
			}
			continue
		}
		// Only failed segments retry on the single-segment path (including H1 strict retry).
		slog.Warn("translation.stage", "traceId", traceRoot(sr.trace), "phase", "translate.batch_segment_retry", "outcome", "retry", "route_id", rt.id, "index", m.g.leader.Index, "reason", bRes.parsed.reasons[k], "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translateStream")
		m := m
		sr.flightWG.Add(1)
		go func() {
			defer sr.flightWG.Done()
			_ = sendSingleRetryResult(m)
		}()
	}
}

func (sr *streamRunner) sendBatchSingleRetry(rt routeEntry, m *streamCloudBatchMember) error {
	cTr, cDetected, cErr := sr.runCloudRoute(m.flight.flightCtx, rt, m.g.leader, m.g.leader.Priority, m.rw, m.matchedGlossary, m.segStat)
	if cErr == nil {
		m.segStat.ok(rt.id, rt.model)
		if len(m.matchedGlossary) > 0 {
			if missed := countGlossaryMisses(cTr, m.matchedGlossary); missed > 0 {
				m.segStat.termMissed(rt.id, rt.model, missed)
			}
		}
		scopeUsed := rt.scope
		if m.segSuffix != "" {
			scopeUsed = rt.scope + m.segSuffix
		}
		m.doneCh <- streamTranslateResult{
			tr:                 cTr,
			channel:            "cloud",
			routeID:            rt.id,
			modelName:          rt.model,
			scopeUsed:          scopeUsed,
			detectedSourceLang: cDetected,
		}
		return nil
	}
	m.segStat.fail(rt.id, rt.model, cErr)
	m.doneCh <- streamTranslateResult{err: cErr, channel: "cloud", routeID: rt.id, retryAfterSecs: routeRetryAfterSeconds(sr.root, rt.id, cErr)}
	return cErr
}
