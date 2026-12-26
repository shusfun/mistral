package store

import (
	"strings"
	"time"
)

type UsageBucketView struct {
	Requests          int64 `json:"requests"`
	RetryRequests     int64 `json:"retry_requests"`
	PromptTokens      int64 `json:"prompt_tokens"`
	CompletionTokens  int64 `json:"completion_tokens"`
	Chars             int64 `json:"chars"`
	EstimatedRequests int64 `json:"estimated_requests,omitempty"`
}

type DailyUsageView struct {
	Date                  string                     `json:"date"`
	TotalRequests         int64                      `json:"total_requests"`
	CloudRequests         int64                      `json:"cloud_requests"`
	LocalRequests         int64                      `json:"local_requests"`
	CloudPromptTokens     int64                      `json:"cloud_prompt_tokens"`
	CloudCompletionTokens int64                      `json:"cloud_completion_tokens"`
	LocalPromptTokens     int64                      `json:"local_prompt_tokens"`
	LocalCompletionTokens int64                      `json:"local_completion_tokens"`
	ByModel               map[string]UsageBucketView `json:"by_model"`
}

type UsageStoreView struct {
	Days                  map[string]DailyUsageView `json:"days"`
	TodayCloudRequests    int64                     `json:"today_cloud_requests"`
	TodayCloudTokens      int64                     `json:"today_cloud_tokens"`
	TotalCloudRequests    int64                     `json:"total_cloud_requests"`
	TotalCloudRetries     int64                     `json:"total_cloud_retries"`
	TotalLocalRequests    int64                     `json:"total_local_requests"`
	TotalPromptTokens     int64                     `json:"total_prompt_tokens"`
	TotalCompletionTokens int64                     `json:"total_completion_tokens"`
	EstimatedCount        int64                     `json:"estimated_count"`
}

type UsageAttempt struct {
	Channel          string
	ModelKey         string
	IsRetry          bool
	PromptTokens     int64
	CompletionTokens int64
	Chars            int64
	Estimated        bool
}

type usageDeltaKey struct {
	day       string
	bucketKey string
	channel   string
}

type usageDelta struct {
	requests          int64
	retryRequests     int64
	promptTokens      int64
	completionTokens  int64
	chars             int64
	estimatedRequests int64
}

func (s *Store) nowTime() time.Time {
	if s.usageNow != nil {
		return s.usageNow()
	}
	return time.Now()
}

func localTodayKey(now time.Time) string {
	return now.Local().Format("2006-01-02")
}

// SetUsageChangedHook registers a lightweight invalidation callback invoked
// after RecordUsage or ClearUsage succeeds. It is never called under usageMu.
func (s *Store) SetUsageChangedHook(fn func()) {
	if fn == nil {
		s.usageChanged.Store(nil)
		return
	}
	f := fn
	s.usageChanged.Store(&f)
}

func (s *Store) notifyUsageChanged() {
	if fp := s.usageChanged.Load(); fp != nil && *fp != nil {
		(*fp)()
	}
}

func (s *Store) RecordUsage(a UsageAttempt) error {
	ch := a.Channel
	if ch != "local" {
		ch = "cloud"
	}
	modelKey := strings.TrimSpace(a.ModelKey)
	if modelKey == "" {
		modelKey = "unknown"
	}
	bucketKey := ch + ":" + modelKey
	today := localTodayKey(s.nowTime())

	var retryInc, estInc int64
	if a.IsRetry {
		retryInc = 1
	}
	if a.Estimated {
		estInc = 1
	}

	k := usageDeltaKey{day: today, bucketKey: bucketKey, channel: ch}
	s.usageMu.Lock()
	if s.usagePending == nil {
		s.usagePending = make(map[usageDeltaKey]usageDelta)
	}
	d := s.usagePending[k]
	d.requests++
	d.retryRequests += retryInc
	d.promptTokens += a.PromptTokens
	d.completionTokens += a.CompletionTokens
	d.chars += a.Chars
	d.estimatedRequests += estInc
	s.usagePending[k] = d
	s.usageDirty = true
	s.usageMu.Unlock()
	s.notifyUsageChanged()
	return nil
}

func (s *Store) flushUsage() error {
	s.usageFlushMu.Lock()
	defer s.usageFlushMu.Unlock()

	s.usageMu.Lock()
	if !s.usageDirty || len(s.usagePending) == 0 {
		s.usageMu.Unlock()
		return nil
	}
	snap := s.usagePending
	s.usagePending = make(map[usageDeltaKey]usageDelta)
	s.usageDirty = false
	cutoff := localTodayKey(s.nowTime().AddDate(0, 0, -(MaxUsageDays - 1)))
	needCleanup := s.usageLastCleanup != cutoff
	s.usageMu.Unlock()

	restore := func() {
		s.usageMu.Lock()
		if s.usagePending == nil {
			s.usagePending = make(map[usageDeltaKey]usageDelta, len(snap))
		}
		for k, d := range snap {
			cur := s.usagePending[k]
			cur.requests += d.requests
			cur.retryRequests += d.retryRequests
			cur.promptTokens += d.promptTokens
			cur.completionTokens += d.completionTokens
			cur.chars += d.chars
			cur.estimatedRequests += d.estimatedRequests
			s.usagePending[k] = cur
		}
		s.usageDirty = true
		s.usageMu.Unlock()
	}

	tx, err := s.db.Begin()
	if err != nil {
		restore()
		return err
	}
	stmt, err := tx.Prepare(
		`INSERT INTO daily_usage(day, bucket_key, channel, requests, retry_requests, prompt_tokens, completion_tokens, chars, estimated_requests)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(day, bucket_key) DO UPDATE SET
		   requests = requests + excluded.requests,
		   retry_requests = retry_requests + excluded.retry_requests,
		   prompt_tokens = prompt_tokens + excluded.prompt_tokens,
		   completion_tokens = completion_tokens + excluded.completion_tokens,
		   chars = chars + excluded.chars,
		   estimated_requests = estimated_requests + excluded.estimated_requests`,
	)
	if err != nil {
		_ = tx.Rollback()
		restore()
		return err
	}
	for k, d := range snap {
		if _, err := stmt.Exec(k.day, k.bucketKey, k.channel, d.requests, d.retryRequests, d.promptTokens, d.completionTokens, d.chars, d.estimatedRequests); err != nil {
			_ = stmt.Close()
			_ = tx.Rollback()
			restore()
			return err
		}
	}
	_ = stmt.Close()
	if needCleanup {
		if _, err := tx.Exec(`DELETE FROM daily_usage WHERE day < ?`, cutoff); err != nil {
			_ = tx.Rollback()
			restore()
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		restore()
		return err
	}
	if needCleanup {
		s.usageMu.Lock()
		s.usageLastCleanup = cutoff
		s.usageMu.Unlock()
	}
	s.dbWrites.Add(1)
	return nil
}

func (s *Store) UsageSummary() (UsageStoreView, error) {
	// Serialize with flushUsage/ClearUsage so reads never observe the gap after
	// usagePending is drained and before the SQLite transaction commits.
	// Lock order matches flushUsage/ClearUsage: usageFlushMu -> usageMu.
	s.usageFlushMu.Lock()
	defer s.usageFlushMu.Unlock()

	out := UsageStoreView{
		Days: make(map[string]DailyUsageView),
	}
	rows, err := s.readDB.Query(`SELECT day, bucket_key, channel, requests, retry_requests, prompt_tokens, completion_tokens, chars, estimated_requests FROM daily_usage ORDER BY day ASC`)
	if err != nil {
		return out, err
	}
	defer rows.Close()

	today := localTodayKey(s.nowTime())
	applyRow := func(day, bucketKey, channel string, b UsageBucketView) {
		dv, ok := out.Days[day]
		if !ok {
			dv = DailyUsageView{
				Date:    day,
				ByModel: make(map[string]UsageBucketView),
			}
		}
		existing := dv.ByModel[bucketKey]
		existing.Requests += b.Requests
		existing.RetryRequests += b.RetryRequests
		existing.PromptTokens += b.PromptTokens
		existing.CompletionTokens += b.CompletionTokens
		existing.Chars += b.Chars
		existing.EstimatedRequests += b.EstimatedRequests
		dv.ByModel[bucketKey] = existing

		dv.TotalRequests += b.Requests
		if channel == "local" {
			dv.LocalRequests += b.Requests
			dv.LocalPromptTokens += b.PromptTokens
			dv.LocalCompletionTokens += b.CompletionTokens
			out.TotalLocalRequests += b.Requests
		} else {
			dv.CloudRequests += b.Requests
			dv.CloudPromptTokens += b.PromptTokens
			dv.CloudCompletionTokens += b.CompletionTokens
			out.TotalCloudRequests += b.Requests
			out.TotalCloudRetries += b.RetryRequests
			if day == today {
				out.TodayCloudRequests += b.Requests
				out.TodayCloudTokens += b.PromptTokens + b.CompletionTokens
			}
		}
		out.TotalPromptTokens += b.PromptTokens
		out.TotalCompletionTokens += b.CompletionTokens
		out.EstimatedCount += b.EstimatedRequests
		out.Days[day] = dv
	}

	for rows.Next() {
		var day, bucketKey, channel string
		var b UsageBucketView
		if err := rows.Scan(&day, &bucketKey, &channel, &b.Requests, &b.RetryRequests, &b.PromptTokens, &b.CompletionTokens, &b.Chars, &b.EstimatedRequests); err != nil {
			continue
		}
		applyRow(day, bucketKey, channel, b)
	}
	_ = rows.Close()

	s.usageMu.Lock()
	var pendingCopy map[usageDeltaKey]usageDelta
	if len(s.usagePending) > 0 {
		pendingCopy = make(map[usageDeltaKey]usageDelta, len(s.usagePending))
		for k, d := range s.usagePending {
			pendingCopy[k] = d
		}
	}
	s.usageMu.Unlock()

	for k, d := range pendingCopy {
		applyRow(k.day, k.bucketKey, k.channel, UsageBucketView{
			Requests:          d.requests,
			RetryRequests:     d.retryRequests,
			PromptTokens:      d.promptTokens,
			CompletionTokens:  d.completionTokens,
			Chars:             d.chars,
			EstimatedRequests: d.estimatedRequests,
		})
	}
	return out, nil
}

func (s *Store) ClearUsage() error {
	s.usageFlushMu.Lock()
	defer s.usageFlushMu.Unlock()
	s.usageMu.Lock()
	s.usagePending = make(map[usageDeltaKey]usageDelta)
	s.usageDirty = false
	s.usageLastCleanup = ""
	s.usageMu.Unlock()
	_, err := s.db.Exec(`DELETE FROM daily_usage`)
	if err == nil {
		s.notifyUsageChanged()
	}
	return err
}
