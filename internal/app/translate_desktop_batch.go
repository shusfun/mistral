package app

import (
	"errors"
	"net/http"
	"time"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/store"
)

type desktopPendingItem struct {
	idx             int
	seg             string
	rawSrc          string
	item            OCRParagraph
	matchedGlossary []store.GlossaryEntry
	segSuffix       string
	segStat         *segmentStatTracker
	prefilledTr     string
	prefilledOK     bool
	prefilledErr    error
}

type desktopNonVerbatimItem struct {
	idx     int
	seg     string
	rawSrc  string
	item    OCRParagraph
	meta    segmentMeta
	segStat *segmentStatTracker
}

type desktopExecOutcome struct {
	fallbackReason            string
	modelUsed                 string
	detectedSourceLang        string
	firstFailChannel          string
	firstFailRouteID          string
	firstFailErrObj           error
	cloudConfirmationRequired bool
	cancelled                 bool
}

func (a *App) preTranslateDesktopCloudBatch(
	r *http.Request,
	req TranslateRequest,
	trace string,
	tgtLang string,
	routes []routeEntry,
	batchRouteIdx int,
	pending []desktopPendingItem,
	imageDerived bool,
	canSendCloud func() bool,
	confirmCloudSave *bool,
	logStage func(phase, outcome string, index int),
) {
	root := a.root()
	if batchRouteIdx < 0 || !canBatchCloudRoute(routes[batchRouteIdx]) || !canSendCloud() || len(pending) <= 1 {
		return
	}
	rt := routes[batchRouteIdx]
	// Deduplicate identical source+glossary pairs so sync multi-segment batching translates each unique line once.
	type syncGroup struct {
		leaderPendingIdx int
		memberIdxs       []int
	}
	groups := make([]syncGroup, 0, len(pending))
	groupByKey := make(map[string]int, len(pending))
	for k, p := range pending {
		gKey := p.seg + "\x00" + p.segSuffix
		if gi, exists := groupByKey[gKey]; exists {
			groups[gi].memberIdxs = append(groups[gi].memberIdxs, k)
		} else {
			groupByKey[gKey] = len(groups)
			groups = append(groups, syncGroup{leaderPendingIdx: k, memberIdxs: []int{k}})
		}
	}
	planItems := make([]batchPlanItem, len(groups))
	for gi, g := range groups {
		planItems[gi] = batchPlanItem{Priority: 0, Runes: utf8.RuneCountInString(pending[g.leaderPendingIdx].seg)}
	}
	for _, pb := range planCloudBatches(planItems) {
		if len(pb) < 2 {
			continue
		}
		if imageDerived && req.ConfirmCloudImage && !req.ReadyOnly && !*confirmCloudSave {
			root.mu.Lock()
			if !root.config.CloudImageConfirmed {
				root.config.CloudImageConfirmed = true
				*confirmCloudSave = true
			}
			root.mu.Unlock()
			if *confirmCloudSave {
				logStage("ocr.privacy_confirmation", "accepted", -1)
			}
		}
		br := root.ensureBreakers()
		ok, isProbe := br.allowOrWaitProbe(r.Context(), rt.id)
		if !ok {
			for _, gi := range pb {
				for _, k := range groups[gi].memberIdxs {
					pending[k].prefilledErr = errors.New("route_unavailable")
				}
			}
			continue
		}
		chLim := root.ensureChannelLimiter(rt.id)
		waiter := chLim.sem.reserve(0)
		if err := chLim.sem.wait(r.Context(), waiter); err != nil {
			if isProbe {
				br.releaseProbe(rt.id)
			}
			for _, gi := range pb {
				for _, k := range groups[gi].memberIdxs {
					pending[k].prefilledErr = errors.New("cancelled")
				}
			}
			continue
		}
		sources := make([]string, len(pb))
		glossaryLists := make([][]store.GlossaryEntry, len(pb))
		for j, gi := range pb {
			pk := groups[gi].leaderPendingIdx
			sources[j] = pending[pk].seg
			glossaryLists[j] = pending[pk].matchedGlossary
		}
		batchStarted := time.Now()
		bRes := root.translateCloudBatchOpts(r.Context(), rt.channel, "", sources, tgtLang, trace, glossaryLists, true, true)
		batchElapsed := time.Since(batchStarted)
		pending[groups[pb[0]].leaderPendingIdx].segStat.req(rt.id, rt.model, bRes.calls)
		if bRes.err != nil {
			if isPermanentRouteError(bRes.err) {
				br.recordPermanentDetail(rt.id, bRes.err.Error(), routeErrorDetail(bRes.err, rt.channel.APIKey))
			} else if isTransientRouteError(bRes.err) {
				br.recordTransientDetail(rt.id, bRes.err.Error(), routeErrorDetail(bRes.err, rt.channel.APIKey), routeErrorRetryAfter(bRes.err))
				if isAdaptiveBackoffError(bRes.err) && chLim.recordBackoff(br.cooldownUntil(rt.id)) {
					root.notifyEventSubscribers()
				}
			} else if isProbe {
				br.releaseProbe(rt.id)
			}
			chLim.sem.release()
			for _, gi := range pb {
				for _, k := range groups[gi].memberIdxs {
					pending[k].segStat.fail(rt.id, rt.model, bRes.err)
					pending[k].prefilledErr = bRes.err
				}
			}
			continue
		}
		if bRes.parsed.wholeFailed {
			if isProbe {
				br.releaseProbe(rt.id)
			}
			chLim.sem.release()
			continue
		}
		validCount := 0
		for j, gi := range pb {
			if bRes.parsed.valid[j] {
				validCount++
				for _, k := range groups[gi].memberIdxs {
					pending[k].prefilledTr = bRes.parsed.translations[j]
					pending[k].prefilledOK = true
				}
			}
		}
		br.recordSuccessLatency(rt.id, batchElapsed)
		if chLim.recordSuccessWeight(validCount) {
			root.notifyEventSubscribers()
		}
		chLim.sem.release()
	}
}

func executeDesktopPending(
	r *http.Request,
	st *store.Store,
	brAll *breakerRegistry,
	routes []routeEntry,
	batchRouteIdx int,
	pending []desktopPendingItem,
	results []TranslateSegmentResult,
	routing, srcLang, tgtLang string,
	cloudConfigured bool,
	canSendCloud func() bool,
	translateLocal func(source string, index int) (string, string, error),
	translateCloudRoute func(rt routeEntry, source, targetLang string, matchedGlossary []store.GlossaryEntry, segStat *segmentStatTracker) (string, string, error),
	logStage func(phase, outcome string, index int),
) desktopExecOutcome {
	var out desktopExecOutcome
	for _, p := range pending {
		i := p.idx
		seg := p.seg
		rawSrc := p.rawSrc
		item := p.item
		matchedGlossary := p.matchedGlossary
		segSuffix := p.segSuffix
		segStat := p.segStat
		if r.Context().Err() != nil {
			logStage("translate.end", "cancelled", i)
			out.cancelled = true
			return out
		}
		logStage("model.request", routing, i)

		var firstFail string
		var bestErr error
		var bestCh, bestRouteID, bestModel string
		var gotTr, gotCh, gotModel, gotScope, gotDetectedLang string
		needCloudConfirm := false
		recordCandidate := func(ch, routeID, model string, err error) {
			if err == nil {
				return
			}
			if routeErrorPriority(err) > routeErrorPriority(bestErr) {
				bestErr = err
				bestCh = ch
				bestRouteID = routeID
				bestModel = model
			}
		}
		for rIdx, rt := range routes {
			if rIdx == batchRouteIdx && p.prefilledOK {
				segStat.ok(rt.id, rt.model)
				if rt.kind != "deepl" && len(matchedGlossary) > 0 {
					if missed := countGlossaryMisses(p.prefilledTr, matchedGlossary); missed > 0 {
						segStat.termMissed(rt.id, rt.model, missed)
					}
				}
				gotTr = p.prefilledTr
				gotCh = "cloud"
				gotModel = rt.model
				gotScope = rt.scope
				if rt.kind != "deepl" && segSuffix != "" {
					gotScope = rt.scope + segSuffix
				}
				break
			}
			if rIdx == batchRouteIdx && p.prefilledErr != nil {
				firstFail = p.prefilledErr.Error()
				recordCandidate("cloud", rt.id, rt.model, p.prefilledErr)
				continue
			}
			if rt.kind == "local" {
				segStat.req("local", rt.model, 1)
				localStarted := time.Now()
				tr, mUsed, err := translateLocal(seg, i)
				localElapsed := time.Since(localStarted)
				if err == nil {
					brAll.recordSuccessLatency("local", localElapsed)
					segStat.ok("local", mUsed)
					gotTr = tr
					gotCh = "local"
					gotModel = mUsed
					gotScope = rt.scope
					break
				}
				segStat.fail("local", "", err)
				logStage("model.local_failed", err.Error(), i)
				if firstFail == "" && rIdx == 0 {
					firstFail = err.Error()
				}
				recordCandidate("local", "local", rt.model, err)
				continue
			}
			if !canSendCloud() {
				needCloudConfirm = true
				recordCandidate("cloud", rt.id, rt.model, errors.New("cloud_image_confirmation_required"))
				continue
			}
			cTr, cDetected, err := translateCloudRoute(rt, seg, tgtLang, matchedGlossary, segStat)
			if err == nil {
				segStat.ok(rt.id, rt.model)
				if rt.kind != "deepl" && len(matchedGlossary) > 0 {
					if missed := countGlossaryMisses(cTr, matchedGlossary); missed > 0 {
						segStat.termMissed(rt.id, rt.model, missed)
					}
				}
				gotTr = cTr
				gotCh = "cloud"
				gotModel = rt.model
				gotScope = rt.scope
				if rt.kind != "deepl" && segSuffix != "" {
					gotScope = rt.scope + segSuffix
				}
				gotDetectedLang = cDetected
				break
			}
			segStat.fail(rt.id, rt.model, err)
			if firstFail == "" && rIdx == 0 {
				firstFail = err.Error()
			}
			recordCandidate("cloud", rt.id, rt.model, err)
		}

		if gotTr != "" {
			out.modelUsed = gotModel
			if out.detectedSourceLang == "" && gotDetectedLang != "" {
				out.detectedSourceLang = gotDetectedLang
			}
			if firstFail != "" && out.fallbackReason == "" {
				out.fallbackReason = firstFail
			}
			results[i] = TranslateSegmentResult{Source: seg, RawSource: rawSrc, Box: item.Box, Lines: item.Lines, Translation: gotTr, Channel: gotCh}
			if st != nil && gotScope != "" {
				_ = st.EnqueueModelCache([]store.ModelCacheEntry{{Source: seg, Translation: gotTr, SourceLang: srcLang, TargetLang: tgtLang, Channel: gotCh, Scope: gotScope}})
			}
		} else {
			if needCloudConfirm && cloudConfigured {
				out.cloudConfirmationRequired = true
			}
			errCode := "no_available_route"
			if bestErr != nil {
				errCode = bestErr.Error()
			}
			if !(needCloudConfirm && cloudConfigured) {
				segStat.giveUp(bestRouteID, bestModel, errors.New(errCode))
			}
			if out.firstFailErrObj == nil || routeErrorPriority(bestErr) > routeErrorPriority(out.firstFailErrObj) {
				out.firstFailChannel = bestCh
				out.firstFailRouteID = bestRouteID
				out.firstFailErrObj = bestErr
			}
			results[i] = TranslateSegmentResult{Source: seg, RawSource: rawSrc, Box: item.Box, Lines: item.Lines, Error: errCode}
		}
		outcome := results[i].Channel
		if results[i].Error != "" {
			outcome = results[i].Error
		}
		logStage("segment.end", outcome, i)
	}
	return out
}
