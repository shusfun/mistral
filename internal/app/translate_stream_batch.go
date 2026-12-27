package app

import (
	"context"
	"errors"
	"sync"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/store"
)

type streamGroupFlight struct {
	idx          int
	flightKey    string
	call         *inflightTranslation
	flightCtx    context.Context
	flightCancel context.CancelFunc
	joined       bool
}

type streamCloudBatchMember struct {
	gi              int
	g               *streamSegGroup
	rw              *routeWaiter
	flight          streamGroupFlight
	segStat         *segmentStatTracker
	matchedGlossary []store.GlossaryEntry
	segSuffix       string
	detached        bool
	cancelled       bool
	detachedPrio    int
	detachCh        chan struct{}
	doneCh          chan streamTranslateResult
}

type streamCloudBatchJob struct {
	mu         sync.Mutex
	priority   int
	dispatched bool
	sem        *prioritySemaphore
	waiter     *priorityWaiter
	members    []*streamCloudBatchMember
	cancelCtx  context.CancelFunc
}

type streamBatchJobEntry struct {
	job     *streamCloudBatchJob
	ctx     context.Context
	chLim   *cloudChannelLimiter
	isProbe bool
}

func cancelStreamBatchMember(job *streamCloudBatchJob, m *streamCloudBatchMember) {
	job.mu.Lock()
	if !m.cancelled && !m.detached {
		m.cancelled = true
		active := 0
		for _, other := range job.members {
			if !other.detached && !other.cancelled {
				active++
			}
		}
		if active == 0 && job.cancelCtx != nil {
			job.cancelCtx()
		}
	}
	job.mu.Unlock()
}

func (sr *streamRunner) dispatchBatchGroups(groups []*streamSegGroup, places []*priorityWaiter, routeWaiters []*routeWaiter, batchRouteIdx int, registerStreamPlaces func(), wg *sync.WaitGroup) {
	rt := sr.routes[batchRouteIdx]
	flights := make([]streamGroupFlight, len(groups))
	var batchCandidates []int
	for i, g := range groups {
		flightKey := g.key
		sr.inflight.mu.Lock()
		call, exists := sr.inflight.calls[flightKey]
		if exists {
			call.mu.Lock()
			call.waiters++
			call.mu.Unlock()
			sr.inflight.mu.Unlock()
			sr.root.markLiveDirty()
			flights[i] = streamGroupFlight{idx: i, flightKey: flightKey, call: call, joined: true}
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
			flights[i] = streamGroupFlight{idx: i, flightKey: flightKey, call: call, flightCtx: flightCtx, flightCancel: flightCancel}
			batchCandidates = append(batchCandidates, i)
		}
	}

	planItems := make([]batchPlanItem, len(batchCandidates))
	for k, gi := range batchCandidates {
		planItems[k] = batchPlanItem{
			Priority: groups[gi].leader.Priority,
			Runes:    utf8.RuneCountInString(groups[gi].leader.Source),
		}
	}
	plannedBatches := planCloudBatches(planItems)

	var batchJobs []streamBatchJobEntry
	var singleLeaders []streamGroupFlight

	for _, pb := range plannedBatches {
		if len(pb) == 1 {
			singleLeaders = append(singleLeaders, flights[batchCandidates[pb[0]]])
			continue
		}
		ok, isProbe := sr.br.allowOrWaitProbe(sr.streamCtx, rt.id)
		if !ok {
			for _, k := range pb {
				singleLeaders = append(singleLeaders, flights[batchCandidates[k]])
			}
			continue
		}
		chLim := sr.root.ensureChannelLimiter(rt.id)
		batchCtx, batchCancel := context.WithCancel(context.Background())
		prio := groups[batchCandidates[pb[0]]].leader.Priority
		waiter := chLim.sem.reserve(prio)
		job := &streamCloudBatchJob{
			priority:  prio,
			sem:       chLim.sem,
			waiter:    waiter,
			members:   make([]*streamCloudBatchMember, len(pb)),
			cancelCtx: batchCancel,
		}
		for j, k := range pb {
			gi := batchCandidates[k]
			g := groups[gi]
			meta := sr.metaByIdx[g.leader.Index]
			m := &streamCloudBatchMember{
				gi:              gi,
				g:               g,
				rw:              routeWaiters[gi],
				flight:          flights[gi],
				segStat:         sr.root.newSegmentStat(sr.r, g.leader.Source, len(g.members)),
				matchedGlossary: meta.glossaryMatches,
				segSuffix:       meta.glossaryDigest,
				detachCh:        make(chan struct{}),
				doneCh:          make(chan streamTranslateResult, 1),
			}
			job.members[j] = m
		}
		for _, m := range job.members {
			m := m
			m.rw.setCallback(func(newPrio int) bool {
				job.mu.Lock()
				if job.dispatched || m.detached || m.cancelled || newPrio >= job.priority {
					job.mu.Unlock()
					return false
				}
				active := 0
				for _, other := range job.members {
					if !other.detached && !other.cancelled {
						active++
					}
				}
				if active == 1 {
					job.priority = newPrio
					sem := job.sem
					w := job.waiter
					job.mu.Unlock()
					if sem != nil && w != nil {
						return sem.reprioritize(w, newPrio)
					}
					return false
				}
				m.detached = true
				m.detachedPrio = newPrio
				close(m.detachCh)
				job.mu.Unlock()
				return true
			})
		}
		batchJobs = append(batchJobs, streamBatchJobEntry{job: job, ctx: batchCtx, chLim: chLim, isProbe: isProbe})
	}

	// Register /api/v1/translate/priority waiters AFTER batch slots and callbacks are live.
	registerStreamPlaces()

	// Spawn batch coordinators and per-member leader goroutines.
	for _, bj := range batchJobs {
		bj := bj
		job := bj.job
		for _, m := range job.members {
			m := m
			sr.flightWG.Add(1)
			go func() {
				defer sr.flightWG.Done()
				defer m.flight.flightCancel()
				var res streamTranslateResult
				select {
				case <-m.detachCh:
					res = sr.executeGroupFrom(m.flight.flightCtx, m.g, 0, m.detachedPrio, &places[m.gi], m.rw, m.segStat, m.matchedGlossary, m.segSuffix, nil, "", "", "", "")
				case res = <-m.doneCh:
					if res.err != nil && m.flight.flightCtx.Err() == nil {
						if batchRouteIdx+1 < len(sr.routes) {
							res = sr.executeGroupFrom(m.flight.flightCtx, m.g, batchRouteIdx+1, m.g.leader.Priority, &places[m.gi], m.rw, m.segStat, m.matchedGlossary, m.segSuffix, res.err, res.channel, res.routeID, rt.model, res.err.Error())
						} else {
							m.segStat.giveUp(res.routeID, rt.model, res.err)
						}
					}
				case <-m.flight.flightCtx.Done():
					cancelStreamBatchMember(job, m)
					res = streamTranslateResult{err: errors.New("cancelled"), channel: "cloud", routeID: rt.id}
				}
				sr.finishInflight(m.flight.flightKey, m.flight.call, res)
			}()
		}

		sr.flightWG.Add(1)
		go func() {
			defer sr.flightWG.Done()
			sr.runCloudBatchJob(bj, rt)
		}()
	}

	for _, sl := range singleLeaders {
		sl := sl
		g := groups[sl.idx]
		place := places[sl.idx]
		rw := routeWaiters[sl.idx]
		sr.flightWG.Add(1)
		go func() {
			defer sr.flightWG.Done()
			defer sl.flightCancel()
			res := sr.executeGroup(sl.flightCtx, g, &place, rw)
			if place != nil && sr.localSem != nil {
				sr.localSem.cancel(place)
			}
			sr.finishInflight(sl.flightKey, sl.call, res)
		}()
	}

	for i, g := range groups {
		g := g
		fl := flights[i]
		wg.Add(1)
		go func() {
			defer wg.Done()
			if sr.streamCtx.Err() != nil {
				sr.inflight.mu.Lock()
				fl.call.mu.Lock()
				fl.call.waiters--
				lastWaiter := fl.call.waiters == 0
				wasCoalesced := fl.call.waiters >= 1
				fl.call.mu.Unlock()
				deleted := false
				if lastWaiter && sr.inflight.calls[fl.flightKey] == fl.call {
					delete(sr.inflight.calls, fl.flightKey)
					deleted = true
				}
				sr.inflight.mu.Unlock()
				if deleted || wasCoalesced {
					sr.root.markLiveDirty()
				}
				if lastWaiter {
					fl.call.cancel()
				}
				return
			}
			sr.waitInflightAndEmit(g, fl.flightKey, fl.call)
		}()
	}
}
