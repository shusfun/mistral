package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

var (
	tempStorageScanner = scanTempStorage
	updateStatusReader = readUpdateStatusFile
)

type statusCacheEntry[T any] struct {
	mu       sync.Mutex
	val      T
	at       time.Time
	valid    bool
	gen      uint64
	inflight bool
	done     chan struct{}
}

func (c *statusCacheEntry[T]) get(ttl time.Duration, load func() (T, bool)) (T, bool) {
	for {
		now := time.Now()
		c.mu.Lock()
		if c.valid && now.Sub(c.at) < ttl {
			v := c.val
			c.mu.Unlock()
			return v, true
		}
		if c.inflight {
			ch := c.done
			c.mu.Unlock()
			<-ch
			continue
		}
		myGen := c.gen
		ch := make(chan struct{})
		c.inflight = true
		c.done = ch
		c.mu.Unlock()

		var v T
		var ok bool
		func() {
			defer func() {
				if r := recover(); r != nil {
					c.mu.Lock()
					c.inflight = false
					c.done = nil
					close(ch)
					c.mu.Unlock()
					panic(r)
				}
			}()
			v, ok = load()
		}()

		c.mu.Lock()
		if ok && c.gen == myGen {
			c.val = v
			c.at = time.Now()
			c.valid = true
		}
		c.inflight = false
		c.done = nil
		close(ch)
		c.mu.Unlock()
		return v, ok
	}
}

func (c *statusCacheEntry[T]) set(v T) {
	c.mu.Lock()
	c.gen++
	c.val = v
	c.at = time.Now()
	c.valid = true
	c.mu.Unlock()
}

func (c *statusCacheEntry[T]) invalidate() {
	c.mu.Lock()
	c.gen++
	c.valid = false
	c.mu.Unlock()
}

// --- /api/v1/status caches with TTL + singleflight + gen invalidation ---

func (a *App) cachedTempStorage() TempStorageSummary {
	root := a.root()
	v, _ := root.tempStorageCache.get(statusCacheTTL, func() (TempStorageSummary, bool) {
		root.tempScanCount.Add(1)
		return tempStorageScanner(root.dataDir), true
	})
	return v
}

func (a *App) setTempStorageCache(v TempStorageSummary) {
	a.root().tempStorageCache.set(v)
}

func (a *App) invalidateTempStorageCache() {
	a.root().tempStorageCache.invalidate()
}

// storeStatusNotOpened is returned as the translation_store placeholder when the
// store has not been opened yet, preventing status/SSE polling from materializing
// translation.sqlite3 on disk in idle plugin mode.
func storeStatusNotOpened() map[string]any {
	return map[string]any{"state": "not_opened"}
}

func (a *App) cachedStoreStatus() (any, bool) {
	root := a.root()
	root.mu.Lock()
	st := root.store
	root.mu.Unlock()
	if st == nil {
		return storeStatusNotOpened(), true
	}
	v, ok := root.storeStatusCache.get(statusCacheTTL, func() (store.StoreStatus, bool) {
		root.mu.Lock()
		cur := root.store
		root.mu.Unlock()
		if cur == nil {
			return store.StoreStatus{}, false
		}
		root.storeStatusCount.Add(1)
		return cur.Status(), true
	})
	if !ok {
		return storeStatusNotOpened(), true
	}
	return v, true
}

func (a *App) setStoreStatusCache(v store.StoreStatus) {
	a.root().storeStatusCache.set(v)
}

func (a *App) invalidateStoreStatusCache() {
	a.root().storeStatusCache.invalidate()
}

func (a *App) cachedUpdateStatus() map[string]any {
	root := a.root()
	v, _ := root.updateStatusCache.get(statusCacheTTL, func() (map[string]any, bool) {
		return updateStatusReader(root.dataDir), true
	})
	root.mu.Lock()
	checkedAt := root.lastCheckedAt
	checkedVer := root.lastCheckedVersion
	root.mu.Unlock()
	if checkedAt == "" {
		return v
	}
	merged := make(map[string]any, len(v)+2)
	for k, val := range v {
		merged[k] = val
	}
	merged["last_checked_at"] = checkedAt
	if checkedVer != "" {
		merged["last_checked_version"] = checkedVer
	}
	return merged
}

func (a *App) invalidateUpdateStatusCache() {
	a.root().updateStatusCache.invalidate()
}

func readUpdateStatusFile(dataDir string) map[string]any {
	var updateResult map[string]any
	if b, e := os.ReadFile(filepath.Join(dataDir, "update-status.json")); e == nil {
		_ = json.Unmarshal(b, &updateResult)
	}
	return updateResult
}
