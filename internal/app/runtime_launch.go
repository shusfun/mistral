package app

import (
	"context"
	"encoding/json"
	"log/slog"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

type startupOutput struct {
	app     *App
	process *engineProcess
}

func (w startupOutput) Write(b []byte) (int, error) {
	chunk := string(b)
	w.app.mu.Lock()
	tok := w.app.config.Token
	cloudKey := w.app.config.CloudAPIKey
	if w.app.parent != nil {
		w.app.mu.Unlock()
		w.app.parent.mu.Lock()
		tok = w.app.parent.config.Token
		cloudKey = w.app.parent.config.CloudAPIKey
		w.app.parent.mu.Unlock()
		w.app.mu.Lock()
	}
	if w.process.runtimeLog != nil {
		w.process.runtimeLog.Append(chunk, tok, cloudKey)
	}
	select {
	case <-w.process.ready:
		w.app.mu.Unlock()
		return len(b), nil
	default:
	}
	redacted := w.process.startupLog + chunk
	if tok != "" {
		redacted = strings.ReplaceAll(redacted, tok, "[redacted]")
	}
	if cloudKey != "" {
		redacted = strings.ReplaceAll(redacted, cloudKey, "[redacted]")
	}
	w.process.startupLog = redacted
	if len(w.process.startupLog) > 8192 {
		w.process.startupLog = w.process.startupLog[len(w.process.startupLog)-8192:]
	}
	w.app.mu.Unlock()
	return len(b), nil
}

func cooldownDurationForFailures(failures int) time.Duration {
	switch {
	case failures < 2:
		return 0
	case failures == 2:
		return 30 * time.Second
	case failures == 3:
		return 120 * time.Second
	default:
		return 300 * time.Second
	}
}

func (a *App) resetCooldown() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.state.FailureCount = 0
	a.state.CooldownUntil = nil
	if a.state.State == "cooldown" {
		a.state.State = "stopped"
		a.state.Error = ""
		a.state.Detail = ""
		a.state.UpdatedAt = time.Now().UTC()
	}
}

func (a *App) recordEngineFailureLocked(code, detail string, exitCode int, logTail string, countTowardsCooldown bool) {
	now := time.Now().UTC()
	if logTail == "" && a.runtimeLog != nil {
		logTail = a.runtimeLog.Tail(8192)
	}
	if countTowardsCooldown {
		a.state.FailureCount++
	}
	category, summary := classifyEngineFailure(code, detail, logTail)
	a.state.LastFailure = &FailureRecord{
		Code:     code,
		Category: category,
		Summary:  summary,
		Detail:   detail,
		ExitCode: exitCode,
		LogTail:  logTail,
		Time:     now,
	}
	if countTowardsCooldown {
		if d := cooldownDurationForFailures(a.state.FailureCount); d > 0 {
			until := now.Add(d)
			a.state.CooldownUntil = &until
			a.state.State = "cooldown"
		} else {
			a.state.CooldownUntil = nil
			a.state.State = "failed"
		}
	} else {
		a.state.State = "failed"
	}
	a.state.Error = code
	a.state.Detail = detail
	a.state.Stage = ""
	a.state.StartedAt = nil
	a.state.UpdatedAt = now
}

func estimatedLoadMs(sizeBytes int64, backend string) int64 {
	mib := sizeBytes >> 20
	if mib <= 0 {
		mib = 512
	}
	if backend == "cpu" {
		est := mib * 28
		if est < 5000 {
			return 5000
		}
		if est > 240000 {
			return 240000
		}
		return est
	}
	est := mib * 14
	if est < 3500 {
		return 3500
	}
	if est > 180000 {
		return 180000
	}
	return est
}

func estimateModelVRAMBytes(model Installed, tuning Tuning) uint64 {
	weight := uint64(0)
	if model.Size > 0 {
		weight = uint64(model.Size)
	}
	if model.Format == "safetensors" {
		switch tuning.ISQ {
		case "Q4K", "":
			weight = weight / 3
		case "Q6K":
			weight = weight / 2
		}
	}
	return weight + weight/4 + (384 << 20)
}

func (a *App) canonicalID() string {
	if a.parent != nil && a.deploymentID != "" {
		return a.deploymentID
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.config.Model
}

// buildEngineArgs constructs the mistral.rs serve invocation arguments.

func buildEngineArgs(dataDir string, port int, backend, model, modelPath string, in Installed, tuning Tuning, useMemoryOptions bool) []string {
	if tuning.Context == 0 {
		tuning.Context = 4096
	}
	if tuning.Sequences == 0 {
		tuning.Sequences = 4
	}
	args := []string{
		"serve",
		"--host", "127.0.0.1",
		"--port", strconv.Itoa(port),
		"--hf-cache", filepath.Join(dataDir, "hf-cache"),
		"--max-seqs", strconv.Itoa(tuning.Sequences),
		"--disable-access-log",
	}
	if in.Format == "safetensors" {
		overrides, _ := json.Marshal(map[string]int{"max_position_embeddings": tuning.Context})
		args = append(args, "--format", "plain", "-m", modelPath, "--hf-overrides", string(overrides))
		if tuning.ISQ != "" {
			args = append(args, "--isq", strings.ToLower(tuning.ISQ))
		}
	} else {
		args = append(args, "--max-model-len", strconv.Itoa(tuning.Context))
		if len(in.Files) > 1 {
			paths := make([]string, 0, len(in.Files))
			root := filepath.Dir(modelPath)
			for range strings.Split(in.Files[0].Path, "/")[1:] {
				root = filepath.Dir(root)
			}
			for _, file := range in.Files {
				paths = append(paths, filepath.Join(root, filepath.FromSlash(file.Path)))
			}
			modelPath = strings.Join(paths, ";")
		}
		args = append(args, "-f", modelPath)
	}
	if tuning.GPU > 0 && backend != "cpu" {
		args = append(args, "--device-layers", "0:"+strconv.Itoa(tuning.GPU))
	}
	if useMemoryOptions && tuning.GPUUtil > 0 {
		args = append(args, "--gpu-memory-utilization", strconv.FormatFloat(tuning.GPUUtil, 'f', 2, 64))
	}
	if useMemoryOptions && tuning.KVCache != "" {
		args = append(args, "--kv-cache", tuning.KVCache)
	}
	if tuning.BatchTokens > 0 {
		args = append(args, "--max-num-batched-tokens", strconv.Itoa(tuning.BatchTokens))
	}
	if strings.HasPrefix(model, "HY-MT") {
		args = append(args, "--tok-model-id", "tencent/HY-MT1.5-1.8B")
	}
	if backend == "cpu" {
		args = append(args, "--cpu")
	}
	return args
}

// coordinateResourcesBeforeStart enforces MaxRunningDeployments and GPU VRAM headroom by stopping LRU idle instances (M-R4).
func (a *App) coordinateResourcesBeforeStart(ctx context.Context, target *App, backend string, model Installed, tuning Tuning) {
	root := a.root()
	all := append([]*App{root}, root.children()...)

	type candidate struct {
		app     *App
		id      string
		lastUse time.Time
	}

	collectRunning := func() (totalRunning int, idle []candidate) {
		for _, inst := range all {
			if inst == target {
				continue
			}
			inst.mu.Lock()
			running := inst.engine != nil && (inst.state.State == "running" || inst.state.State == "loading")
			canEvict := inst.engine != nil && inst.state.State == "running" && inst.state.Active == 0
			lu := inst.lastUse
			inst.mu.Unlock()
			if running {
				totalRunning++
			}
			if canEvict {
				idle = append(idle, candidate{app: inst, id: inst.canonicalID(), lastUse: lu})
			}
		}
		sort.Slice(idle, func(i, j int) bool { return idle[i].lastUse.Before(idle[j].lastUse) })
		return totalRunning, idle
	}

	recordEviction := func(id string) {
		root.mu.Lock()
		root.evictedDeployments = append(root.evictedDeployments, id)
		if len(root.evictedDeployments) > 10 {
			root.evictedDeployments = root.evictedDeployments[len(root.evictedDeployments)-10:]
		}
		root.mu.Unlock()
		slog.Info("runtime.evicted_idle_deployment", "victim", id, "for", target.canonicalID())
	}

	root.mu.Lock()
	maxRun := root.config.MaxRunningDeployments
	root.mu.Unlock()

	if maxRun > 0 {
		for range len(all) {
			totalRunning, idle := collectRunning()
			if totalRunning < maxRun || len(idle) == 0 {
				break
			}
			victim := idle[0]
			if !victim.app.stopIfInactive() {
				break
			}
			recordEviction(victim.id)
		}
	}

	if (backend == "cuda" || backend == "metal") && model.Size > 0 {
		required := estimateModelVRAMBytes(model, tuning)
		for range len(all) {
			_, idle := collectRunning()
			if len(idle) == 0 {
				break
			}
			detectCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			dev := detectDevice(detectCtx)
			cancel()
			var avail uint64
			if dev.Unified {
				avail = dev.Available
			} else {
				for _, g := range dev.GPUs {
					if g.Available > avail {
						avail = g.Available
					}
				}
			}
			if avail == 0 || avail >= required {
				break
			}
			victim := idle[0]
			if !victim.app.stopIfInactive() {
				break
			}
			recordEviction(victim.id)
		}
	}
}
