package app

import (
	"math"
	"sort"
	"time"
)

// --- API view types ---

type RouteStatsView struct {
	RouteID       string           `json:"route_id"`
	RouteLabel    string           `json:"route_label"`
	Model         string           `json:"model"`
	TotalSegments int64            `json:"total_segments"`
	SuccessCount  int64            `json:"success_count"`
	FailureCount  int64            `json:"failure_count"`
	RequestCount  int64            `json:"request_count"`
	CacheHits     int64            `json:"cache_hits"`
	TermKept      int64            `json:"term_kept"`
	TermMissed    int64            `json:"term_missed"`
	VerbatimCount int64            `json:"verbatim_count"`
	FallbackCount int64            `json:"fallback_count"`
	Chars         int64            `json:"chars"`
	SuccessRate   *float64         `json:"success_rate"`
	P50Ms         int64            `json:"p50_ms"`
	P95Ms         int64            `json:"p95_ms"`
	Errors        map[string]int64 `json:"errors"`
}

type ClientStatsView struct {
	ClientKey         string           `json:"client_key"`
	ClientType        string           `json:"client_type"`
	ClientID          string           `json:"client_id"`
	DisplayName       string           `json:"display_name"`
	TotalSegments     int64            `json:"total_segments"`
	SuccessCount      int64            `json:"success_count"`
	FailureCount      int64            `json:"failure_count"`
	RequestCount      int64            `json:"request_count"`
	CacheHits         int64            `json:"cache_hits"`
	TermKept          int64            `json:"term_kept"`
	TermMissed        int64            `json:"term_missed"`
	VerbatimCount     int64            `json:"verbatim_count"`
	FallbackCount     int64            `json:"fallback_count"`
	Chars             int64            `json:"chars"`
	SuccessRate       *float64         `json:"success_rate"`
	CacheHitRate      *float64         `json:"cache_hit_rate"`
	P50Ms             int64            `json:"p50_ms"`
	P95Ms             int64            `json:"p95_ms"`
	PrimaryRouteID    string           `json:"primary_route_id"`
	PrimaryRouteLabel string           `json:"primary_route_label"`
	PrimaryModel      string           `json:"primary_model"`
	Errors            map[string]int64 `json:"errors"`
	Routes            []RouteStatsView `json:"routes"`
}

type StatsResponse struct {
	Window        string            `json:"window"`
	WindowStart   string            `json:"window_start"`
	WindowEnd     string            `json:"window_end"`
	Timezone      string            `json:"timezone"`
	TotalSegments int64             `json:"total_segments"`
	TotalRequests int64             `json:"total_requests"`
	Clients       []ClientStatsView `json:"clients"`
}

func resolveStatsWindowBounds(now time.Time, window string) (string, time.Time, int64, bool) {
	loc := now.Location()
	localNow := now.In(loc)
	switch window {
	case "", "today":
		start := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, loc)
		return "today", start, start.Unix(), true
	case "1h":
		start := localNow.Add(-1 * time.Hour)
		return "1h", start, start.Unix() - 3599, true
	case "24h":
		start := localNow.Add(-24 * time.Hour)
		return "24h", start, start.Unix() - 3599, true
	case "48h":
		start := localNow.Add(-48 * time.Hour)
		return "48h", start, start.Unix() - 3599, true
	default:
		return "", time.Time{}, 0, false
	}
}

func ratePtr(num, den int64) *float64 {
	if den <= 0 {
		return nil
	}
	v := math.Round(float64(num)*10000/float64(den)) / 10000
	return &v
}

func defaultClientDisplayName(cType, cID string, grantLabels map[string]string) string {
	key := clientPresenceKey(cType, cID)
	if lbl, ok := grantLabels[key]; ok && lbl != "" {
		return lbl
	}
	switch cType {
	case clientTypeT3PowerTools:
		return "T3 PowerTools"
	case clientTypeBrowserExtension:
		return safeGrantLabel(cType, cID, "")
	case "manager":
		return "manager"
	case "api":
		return "api"
	case "glossary_curate":
		return "术语整理"
	case statsOtherKey:
		return statsOtherKey
	default:
		return "unknown"
	}
}

func defaultRouteDisplayLabel(routeID string, channelLabels map[string]string) string {
	if lbl, ok := channelLabels[routeID]; ok && lbl != "" {
		return lbl
	}
	return routeID
}

func compareRouteStatsView(a, b RouteStatsView) bool {
	wa := a.SuccessCount + a.FailureCount
	wb := b.SuccessCount + b.FailureCount
	if wa != wb {
		return wa > wb
	}
	if a.RequestCount != b.RequestCount {
		return a.RequestCount > b.RequestCount
	}
	if a.TotalSegments != b.TotalSegments {
		return a.TotalSegments > b.TotalSegments
	}
	if a.RouteID != b.RouteID {
		return a.RouteID < b.RouteID
	}
	return a.Model < b.Model
}

func isRealStatsRoute(routeID string) bool {
	return routeID != "cache" && routeID != "term" && routeID != "verbatim"
}

func (s *translationStats) query(now time.Time, window string, channelLabels, grantLabels map[string]string) StatsResponse {
	winName, winStart, minHourUnix, ok := resolveStatsWindowBounds(now, window)
	if !ok {
		winName = "today"
		localNow := now.In(now.Location())
		winStart = time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, now.Location())
		minHourUnix = winStart.Unix()
	}
	tzName, _ := now.In(now.Location()).Zone()

	type routeAggKey struct {
		routeID string
		model   string
	}
	type clientAgg struct {
		clientKey  string
		clientType string
		clientID   string
		total      statsBucket
		routes     map[routeAggKey]*statsBucket
	}

	s.mu.Lock()
	s.pruneLocked(now)
	aggByClient := make(map[string]*clientAgg)
	for h, hm := range s.hours {
		if h < minHourUnix {
			continue
		}
		for k, b := range hm {
			ca := aggByClient[k.clientKey]
			if ca == nil {
				ca = &clientAgg{
					clientKey:  k.clientKey,
					clientType: b.clientType,
					clientID:   b.clientID,
					routes:     make(map[routeAggKey]*statsBucket),
				}
				aggByClient[k.clientKey] = ca
			}
			if k.routeID == statsTerminalFailRoute {
				ca.total.failureCount += b.failureCount
				for code, cnt := range b.errors {
					ca.total.errors = addErrorCode(ca.total.errors, code, cnt)
				}
				continue
			}
			ca.total.successCount += b.successCount
			ca.total.requestCount += b.requestCount
			ca.total.cacheHits += b.cacheHits
			ca.total.termKept += b.termKept
			ca.total.termMissed += b.termMissed
			ca.total.verbatimCount += b.verbatimCount
			ca.total.fallbackCount += b.fallbackCount
			ca.total.chars += b.chars
			mergeHistogram(&ca.total.hist, b.hist)

			rk := routeAggKey{routeID: k.routeID, model: k.model}
			rb := ca.routes[rk]
			if rb == nil {
				rb = &statsBucket{}
				ca.routes[rk] = rb
			}
			rb.successCount += b.successCount
			rb.failureCount += b.failureCount
			rb.requestCount += b.requestCount
			rb.cacheHits += b.cacheHits
			rb.termKept += b.termKept
			rb.termMissed += b.termMissed
			rb.verbatimCount += b.verbatimCount
			rb.fallbackCount += b.fallbackCount
			rb.chars += b.chars
			mergeHistogram(&rb.hist, b.hist)
			for code, cnt := range b.errors {
				rb.errors = addErrorCode(rb.errors, code, cnt)
			}
		}
	}
	s.mu.Unlock()

	clients := make([]ClientStatsView, 0, len(aggByClient))
	var grandTotal int64
	var grandRequests int64
	for _, ca := range aggByClient {
		routes := make([]RouteStatsView, 0, len(ca.routes))
		for rk, rb := range ca.routes {
			segTotal := rb.successCount + rb.failureCount + rb.cacheHits + rb.termKept + rb.verbatimCount
			errMap := rb.errors
			if errMap == nil {
				errMap = map[string]int64{}
			}
			rLabel := defaultRouteDisplayLabel(rk.routeID, channelLabels)
			routes = append(routes, RouteStatsView{
				RouteID:       rk.routeID,
				RouteLabel:    rLabel,
				Model:         rk.model,
				TotalSegments: segTotal,
				SuccessCount:  rb.successCount,
				FailureCount:  rb.failureCount,
				RequestCount:  rb.requestCount,
				CacheHits:     rb.cacheHits,
				TermKept:      rb.termKept,
				TermMissed:    rb.termMissed,
				VerbatimCount: rb.verbatimCount,
				FallbackCount: rb.fallbackCount,
				Chars:         rb.chars,
				SuccessRate:   ratePtr(rb.successCount, rb.successCount+rb.failureCount),
				P50Ms:         histogramPercentileMs(rb.hist, 0.50),
				P95Ms:         histogramPercentileMs(rb.hist, 0.95),
				Errors:        errMap,
			})
		}
		sort.Slice(routes, func(i, j int) bool {
			return compareRouteStatsView(routes[i], routes[j])
		})

		var primaryID, primaryLabel, primaryModel string
		for _, rv := range routes {
			if isRealStatsRoute(rv.RouteID) {
				primaryID = rv.RouteID
				primaryLabel = rv.RouteLabel
				primaryModel = rv.Model
				break
			}
		}

		cTotal := ca.total.successCount + ca.total.failureCount + ca.total.cacheHits + ca.total.termKept + ca.total.verbatimCount
		grandTotal += cTotal
		grandRequests += ca.total.requestCount
		cErr := ca.total.errors
		if cErr == nil {
			cErr = map[string]int64{}
		}
		if primaryID == "" && len(routes) > 0 {
			primaryID = routes[0].RouteID
			primaryLabel = routes[0].RouteLabel
			primaryModel = routes[0].Model
		}
		clients = append(clients, ClientStatsView{
			ClientKey:         ca.clientKey,
			ClientType:        ca.clientType,
			ClientID:          ca.clientID,
			DisplayName:       defaultClientDisplayName(ca.clientType, ca.clientID, grantLabels),
			TotalSegments:     cTotal,
			SuccessCount:      ca.total.successCount,
			FailureCount:      ca.total.failureCount,
			RequestCount:      ca.total.requestCount,
			CacheHits:         ca.total.cacheHits,
			TermKept:          ca.total.termKept,
			TermMissed:        ca.total.termMissed,
			VerbatimCount:     ca.total.verbatimCount,
			FallbackCount:     ca.total.fallbackCount,
			Chars:             ca.total.chars,
			SuccessRate:       ratePtr(ca.total.successCount, ca.total.successCount+ca.total.failureCount),
			CacheHitRate:      ratePtr(ca.total.cacheHits, ca.total.successCount+ca.total.failureCount+ca.total.cacheHits),
			P50Ms:             histogramPercentileMs(ca.total.hist, 0.50),
			P95Ms:             histogramPercentileMs(ca.total.hist, 0.95),
			PrimaryRouteID:    primaryID,
			PrimaryRouteLabel: primaryLabel,
			PrimaryModel:      primaryModel,
			Errors:            cErr,
			Routes:            routes,
		})
	}
	sort.Slice(clients, func(i, j int) bool {
		if clients[i].TotalSegments != clients[j].TotalSegments {
			return clients[i].TotalSegments > clients[j].TotalSegments
		}
		if clients[i].RequestCount != clients[j].RequestCount {
			return clients[i].RequestCount > clients[j].RequestCount
		}
		return clients[i].ClientKey < clients[j].ClientKey
	})

	return StatsResponse{
		Window:        winName,
		WindowStart:   winStart.Format(time.RFC3339),
		WindowEnd:     now.In(now.Location()).Format(time.RFC3339),
		Timezone:      tzName,
		TotalSegments: grandTotal,
		TotalRequests: grandRequests,
		Clients:       clients,
	}
}
