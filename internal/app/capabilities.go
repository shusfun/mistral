package app

import (
	"context"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

const maxEngineCapCacheEntries = 16

type engineCapCacheKey struct {
	path        string
	size        int64
	modTimeNano int64
}

var (
	engineCapCacheMu sync.Mutex
	engineCapCache   = make(map[engineCapCacheKey]map[string]bool)
)

func cloneBoolMap(src map[string]bool) map[string]bool {
	out := make(map[string]bool, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}

func probeEngineCapabilities(ctx context.Context, engine string) map[string]bool {
	if engine == "" {
		return map[string]bool{}
	}
	var cacheKey engineCapCacheKey
	cacheable := false
	if fi, err := os.Stat(engine); err == nil && !fi.IsDir() {
		cacheKey = engineCapCacheKey{
			path:        engine,
			size:        fi.Size(),
			modTimeNano: fi.ModTime().UnixNano(),
		}
		cacheable = true
		engineCapCacheMu.Lock()
		if cached, ok := engineCapCache[cacheKey]; ok {
			cp := cloneBoolMap(cached)
			engineCapCacheMu.Unlock()
			return cp
		}
		engineCapCacheMu.Unlock()
	}

	features := map[string]bool{}
	probeCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	cmd := exec.CommandContext(probeCtx, engine, "serve", "--help")
	setProcess(cmd)
	b, e := cmd.Output()
	if e != nil {
		return features
	}
	outStr := string(b)
	for name, flag := range map[string]string{
		"gpu_layers":             "--device-layers",
		"gpu_memory_utilization": "--gpu-memory-utilization",
		"kv_cache":               "--kv-cache",
		"batch_tokens":           "--max-num-batched-tokens",
		"isq":                    "--isq",
	} {
		features[name] = strings.Contains(outStr, flag)
	}
	if cacheable {
		engineCapCacheMu.Lock()
		if len(engineCapCache) >= maxEngineCapCacheEntries {
			for k := range engineCapCache {
				delete(engineCapCache, k)
				break
			}
		}
		engineCapCache[cacheKey] = cloneBoolMap(features)
		engineCapCacheMu.Unlock()
	}
	return features
}

func (a *App) capabilities(w http.ResponseWriter, r *http.Request) {
	limits := map[string]int{
		"max_segments":      maxTranslationSegments,
		"max_segment_chars": maxTranslationSegmentChars,
		"max_total_chars":   maxTranslationTotalChars,
	}
	if !a.isAdminRequest(r) {
		writeJSON(w, 200, map[string]any{
			"features": map[string]bool{},
			"limits":   limits,
		})
		return
	}
	a.mu.Lock()
	engine := a.config.Engine
	backend := r.URL.Query().Get("backend")
	if backend != "" && backend != "auto" {
		engine = ""
		for _, in := range a.installed {
			if in.Kind == "engine" && in.Backend == backend {
				engine = in.Path
			}
		}
	}
	a.mu.Unlock()
	features := probeEngineCapabilities(r.Context(), engine)
	if backend == "cpu" {
		for _, key := range []string{"gpu_layers", "gpu_memory_utilization", "kv_cache"} {
			features[key] = false
		}
	}
	writeJSON(w, 200, map[string]any{
		"features": features,
		"engine":   engine,
		"limits":   limits,
	})
}
