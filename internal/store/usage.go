package store

import (
	"errors"
	"strings"
	"sync"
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

type QuotaGate struct {
	mu      sync.Mutex
	pending int64
}

func localTodayKey(now time.Time) string {
	return now.Local().Format("2006-01-02")
}

func (s *Store) ReserveCloudQuota(dailyRequestLimit, dailyTokenLimit int64) (func(), error) {
	if dailyRequestLimit <= 0 && dailyTokenLimit <= 0 {
		return func() {}, nil
	}
	s.quota.mu.Lock()
	defer s.quota.mu.Unlock()

	today := localTodayKey(time.Now())
	var cloudReq, cloudTok int64
	_ = s.db.QueryRow(
		`SELECT COALESCE(SUM(requests), 0), COALESCE(SUM(prompt_tokens + completion_tokens), 0)
		 FROM daily_usage WHERE day = ? AND channel = 'cloud'`,
		today,
	).Scan(&cloudReq, &cloudTok)

	if dailyRequestLimit > 0 && cloudReq+s.quota.pending >= dailyRequestLimit {
		return nil, errors.New("DAILY_QUOTA_REACHED")
	}
	if dailyTokenLimit > 0 && cloudTok >= dailyTokenLimit {
		return nil, errors.New("DAILY_QUOTA_REACHED")
	}

	s.quota.pending++
	var once sync.Once
	return func() {
		once.Do(func() {
			s.quota.mu.Lock()
			s.quota.pending--
			if s.quota.pending < 0 {
				s.quota.pending = 0
			}
			s.quota.mu.Unlock()
		})
	}, nil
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
	now := time.Now()
	today := localTodayKey(now)
	cutoff := localTodayKey(now.AddDate(0, 0, -(MaxUsageDays - 1)))

	var retryInc, estInc int64
	if a.IsRetry {
		retryInc = 1
	}
	if a.Estimated {
		estInc = 1
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(
		`INSERT INTO daily_usage(day, bucket_key, channel, requests, retry_requests, prompt_tokens, completion_tokens, chars, estimated_requests)
		 VALUES(?, ?, ?, 1, ?, ?, ?, ?, ?)
		 ON CONFLICT(day, bucket_key) DO UPDATE SET
		   requests = requests + 1,
		   retry_requests = retry_requests + excluded.retry_requests,
		   prompt_tokens = prompt_tokens + excluded.prompt_tokens,
		   completion_tokens = completion_tokens + excluded.completion_tokens,
		   chars = chars + excluded.chars,
		   estimated_requests = estimated_requests + excluded.estimated_requests`,
		today, bucketKey, ch, retryInc, a.PromptTokens, a.CompletionTokens, a.Chars, estInc,
	); err != nil {
		_ = tx.Rollback()
		return err
	}
	if _, err := tx.Exec(`DELETE FROM daily_usage WHERE day < ?`, cutoff); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

func (s *Store) UsageSummary() (UsageStoreView, error) {
	out := UsageStoreView{
		Days: make(map[string]DailyUsageView),
	}
	rows, err := s.db.Query(`SELECT day, bucket_key, channel, requests, retry_requests, prompt_tokens, completion_tokens, chars, estimated_requests FROM daily_usage ORDER BY day ASC`)
	if err != nil {
		return out, err
	}
	defer rows.Close()

	today := localTodayKey(time.Now())
	for rows.Next() {
		var day, bucketKey, channel string
		var b UsageBucketView
		if err := rows.Scan(&day, &bucketKey, &channel, &b.Requests, &b.RetryRequests, &b.PromptTokens, &b.CompletionTokens, &b.Chars, &b.EstimatedRequests); err != nil {
			continue
		}
		dv, ok := out.Days[day]
		if !ok {
			dv = DailyUsageView{
				Date:    day,
				ByModel: make(map[string]UsageBucketView),
			}
		}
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
		dv.ByModel[bucketKey] = b
		out.Days[day] = dv
	}
	return out, nil
}

func (s *Store) ClearUsage() error {
	_, err := s.db.Exec(`DELETE FROM daily_usage`)
	return err
}
