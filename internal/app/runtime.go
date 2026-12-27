package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type engineProcess struct {
	cmd        *exec.Cmd
	done       chan struct{}
	ready      chan struct{}
	err        error
	target     string
	modelID    string
	generation string
	startupLog string
	runtimeLog *ringLogBuffer
}

type engineMemoryProfile struct {
	engine, modelPath, revision, backend string
}

var errPagedAttentionMemoryUnsupported = errors.New("paged_attention_memory_unsupported")

func (a *App) ensureEngine(ctx context.Context, trace string) error {
	err := a.waitForEngine(ctx, trace)
	if errors.Is(err, errPagedAttentionMemoryUnsupported) {
		return a.waitForEngine(ctx, trace)
	}
	return err
}

func (a *App) waitForEngine(ctx context.Context, trace string) error {
	if a.parent != nil {
		installed := a.parent.installedSnapshot()
		a.mu.Lock()
		a.installed = installed
		a.mu.Unlock()
	}
	a.lifecycle.Lock()
	if err := ctx.Err(); err != nil {
		a.lifecycle.Unlock()
		return err
	}
	select {
	case <-a.closed:
		a.lifecycle.Unlock()
		return errors.New("manager_stopped")
	default:
	}
	if a.root().isUpdating() {
		a.lifecycle.Unlock()
		return errors.New("manager_updating")
	}

	a.mu.Lock()
	a.warmupPending = false
	if a.engine == nil && a.state.CooldownUntil != nil {
		if time.Now().UTC().Before(*a.state.CooldownUntil) {
			notify := a.state.State != "cooldown"
			a.state.State = "cooldown"
			a.mu.Unlock()
			a.lifecycle.Unlock()
			if notify {
				a.root().notifyEventSubscribers()
			}
			return errors.New("runtime_cooldown")
		}
		a.state.CooldownUntil = nil
	}
	p := a.engine
	var dec BackendDecision
	var path string
	var effectiveTuning Tuning
	if p == nil {
		a.mu.Unlock()
		dec, path, effectiveTuning = a.resolveBackendDecision(ctx)
		a.mu.Lock()
		p = a.engine
	}
	if p == nil {
		backend := dec.Backend
		model := a.config.Model
		var modelPath, revision string
		in, ok := a.modelLocked(model, a.config.ModelVersion)
		if ok {
			modelPath = in.Path
			revision = in.Version + ":" + in.SHA256
		}
		if path == "" || modelPath == "" {
			a.recordEngineFailureLocked("install_engine_and_model_first", "", 0, "", false)
			a.mu.Unlock()
			a.lifecycle.Unlock()
			a.root().notifyEventSubscribers()
			return errors.New("install_engine_and_model_first")
		}
		if _, err := os.Stat(path); err != nil {
			a.recordEngineFailureLocked("engine_missing", err.Error(), 0, "", false)
			a.mu.Unlock()
			a.lifecycle.Unlock()
			a.root().notifyEventSubscribers()
			return errors.New("engine_missing")
		}
		if _, err := os.Stat(modelPath); err != nil {
			a.recordEngineFailureLocked("model_not_installed", err.Error(), 0, "", false)
			a.mu.Unlock()
			a.lifecycle.Unlock()
			a.root().notifyEventSubscribers()
			return errors.New("model_not_installed")
		}
		tuning := effectiveTuning
		memoryProfile := engineMemoryProfile{path, modelPath, revision, backend}
		useMemoryOptions := backend != "cpu" && a.unsupportedEngineMemory != memoryProfile && (tuning.GPUUtil > 0 || tuning.KVCache != "")
		if a.runtimeLog == nil {
			a.runtimeLog = newRingLogBuffer(defaultRingLogCapacity)
		}
		rlog := a.runtimeLog
		a.mu.Unlock()

		// Coordinate concurrent deployments and GPU VRAM headroom before spawning process (M-R4).
		resourceStarted := time.Now()
		a.coordinateResourcesBeforeStart(ctx, a, backend, in, tuning)
		slog.Info("runtime.resource_check", "traceId", traceRoot(trace), "deployment", a.canonicalID(), "durationMs", time.Since(resourceStarted).Milliseconds())
		if err := ctx.Err(); err != nil {
			a.lifecycle.Unlock()
			return err
		}

		port, err := freePort()
		if err != nil {
			a.lifecycle.Unlock()
			return err
		}
		if tuning.Context == 0 {
			tuning.Context = 4096
		}
		if tuning.Sequences == 0 {
			tuning.Sequences = 4
		}
		args := []string{"serve", "--host", "127.0.0.1", "--port", strconv.Itoa(port), "--hf-cache", filepath.Join(a.dataDir, "hf-cache"), "--max-seqs", strconv.Itoa(tuning.Sequences), "--disable-access-log"}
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
		tokArgs, tokWarning, tokOffline := a.resolveHYMTTokenizerArgs(ctx, model, modelPath)
		if len(tokArgs) > 0 {
			args = append(args, tokArgs...)
		}
		if backend == "cpu" {
			args = append(args, "--cpu")
		}
		cmd := exec.Command(path, args...)
		setProcess(cmd)
		cmd.Dir = filepath.Dir(path)
		cmd.Env = engineEnvironmentWithOffline(backend, a.dataDir, tokOffline)
		rlog.Append(fmt.Sprintf("\n--- start generation (%s %s) ---\n", backend, model))
		p = &engineProcess{
			cmd:        cmd,
			done:       make(chan struct{}),
			ready:      make(chan struct{}),
			target:     fmt.Sprintf("http://127.0.0.1:%d", port),
			generation: randomToken()[:16],
			runtimeLog: rlog,
		}
		output := startupOutput{app: a, process: p}
		cmd.Stdout, cmd.Stderr = output, output
		launchStarted := time.Now()
		if err = cmd.Start(); err != nil {
			a.mu.Lock()
			a.recordEngineFailureLocked("engine_start_failed", err.Error(), -1, rlog.Tail(8192), true)
			a.mu.Unlock()
			a.lifecycle.Unlock()
			a.root().notifyEventSubscribers()
			return err
		}
		release, err := ownProcess(cmd)
		if err != nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			a.lifecycle.Unlock()
			return fmt.Errorf("process_supervision_failed: %w", err)
		}
		now := time.Now().UTC()
		a.mu.Lock()
		a.warmupPending = false
		a.engine = p
		a.state.State = "loading"
		a.state.Stage = "starting_process"
		a.state.StartedAt = &now
		a.state.EstimatedMs = estimatedLoadMs(in.Size, backend)
		a.state.Backend = backend
		a.state.DegradedCPU = backend == "cpu" && a.state.DegradedCPU
		a.state.Model = model
		a.state.Revision = revision
		a.state.Error = ""
		a.state.Warning = tokWarning
		a.state.Detail = ""
		a.state.UpdatedAt = now
		a.mu.Unlock()
		a.root().notifyEventSubscribers()
		slog.Info("runtime.start", "traceId", traceRoot(trace), "generation", p.generation, "backend", backend, "model", model, "durationMs", time.Since(launchStarted).Milliseconds())
		go func() {
			defer release()
			err := cmd.Wait()
			exitCode := 0
			if cmd.ProcessState != nil {
				exitCode = cmd.ProcessState.ExitCode()
			}
			logTail := rlog.Tail(8192)
			a.mu.Lock()
			p.err = err
			unexpected := a.engine == p && a.state.State != "stopping"
			retryMemory := unexpected && useMemoryOptions &&
				strings.Contains(p.startupLog, "an explicit memory goal requires supported paged attention")
			notifyExit := false
			if a.engine == p {
				a.engine = nil
				if retryMemory {
					a.unsupportedEngineMemory = memoryProfile
					p.err = errPagedAttentionMemoryUnsupported
					slog.Warn("runtime.memory_options_unsupported", "traceId", traceRoot(trace), "generation", p.generation, "backend", backend, "model", model)
				} else if unexpected {
					code := a.state.Error
					if code == "" {
						code = "engine_exited"
					}
					detail := logTail
					if detail == "" {
						detail = p.startupLog
					}
					if err != nil {
						detail = strings.TrimSpace(detail + "\n" + err.Error())
					} else if detail == "" {
						detail = "engine exited before being stopped"
					}
					a.recordEngineFailureLocked(code, detail, exitCode, logTail, true)
					notifyExit = true
				} else {
					a.state.Stage = ""
					a.state.StartedAt = nil
					a.state.UpdatedAt = time.Now().UTC()
					notifyExit = true
				}
			}
			close(p.done)
			a.mu.Unlock()
			if notifyExit {
				a.root().notifyEventSubscribers()
			}
			slog.Info("runtime.exit", "traceId", traceRoot(trace), "generation", p.generation, "failed", unexpected, "exitCode", exitCode)
		}()
		go a.readiness(p, trace, launchStarted)
	} else {
		a.mu.Unlock()
	}
	a.lifecycle.Unlock()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-p.done:
		if errors.Is(p.err, errPagedAttentionMemoryUnsupported) {
			return p.err
		}
		a.mu.Lock()
		inCooldown := a.state.State == "cooldown"
		a.mu.Unlock()
		if inCooldown {
			return errors.New("runtime_cooldown")
		}
		return errors.New("engine_exited")
	case <-p.ready:
		return nil
	}
}

func (a *App) readiness(p *engineProcess, trace string, launchStarted time.Time) {
	started := launchStarted
	if started.IsZero() {
		started = time.Now()
	}
	timer := time.NewTimer(5 * time.Minute)
	defer timer.Stop()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	fastProbe := time.NewTimer(5 * time.Second)
	defer fastProbe.Stop()
	c := http.Client{Timeout: 2 * time.Second}
	polls := 0
	var firstProbeMs int64 = -1
	for {
		select {
		case <-p.done:
			return
		case <-fastProbe.C:
			ticker.Reset(500 * time.Millisecond)
		case <-timer.C:
			a.mu.Lock()
			if a.engine == p {
				a.state.Error = "model_load_timeout"
				_ = p.cmd.Process.Kill()
			}
			a.mu.Unlock()
			return
		case <-ticker.C:
			polls++
			if polls == 1 {
				a.mu.Lock()
				stageChanged := false
				if a.engine == p && a.state.State == "loading" && a.state.Stage == "starting_process" {
					a.state.Stage = "loading_weights"
					a.state.UpdatedAt = time.Now().UTC()
					stageChanged = true
				}
				a.mu.Unlock()
				if stageChanged {
					a.root().notifyEventSubscribers()
				}
			}
			// Guard against port takeover if our child already exited before readiness completed (M-S29).
			select {
			case <-p.done:
				return
			default:
			}
			req, reqErr := http.NewRequestWithContext(context.Background(), "GET", p.target+"/v1/models", nil)
			if reqErr != nil {
				continue
			}
			req.Header.Set("traceparent", trace)
			resp, err := c.Do(req)
			if polls == 1 {
				firstProbeMs = time.Since(started).Milliseconds()
				outcome := "error"
				statusCode := 0
				if err == nil {
					statusCode = resp.StatusCode
					if resp.StatusCode == 200 {
						outcome = "ok"
					} else {
						outcome = "http_status"
					}
				}
				slog.Info("runtime.first_probe", "traceId", traceRoot(trace), "generation", p.generation, "firstProbeMs", firstProbeMs, "outcome", outcome, "statusCode", statusCode)
			}
			if err == nil {
				var models struct {
					Data []struct {
						ID string `json:"id"`
					} `json:"data"`
				}
				decodeErr := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&models)
				_ = resp.Body.Close()
				if resp.StatusCode != 200 || decodeErr != nil || len(models.Data) == 0 || models.Data[0].ID == "" {
					continue
				}
				select {
				case <-p.done:
					return
				default:
				}
				a.mu.Lock()
				becameReady := false
				if a.engine == p && a.state.State == "loading" {
					p.modelID = models.Data[0].ID
					p.startupLog = ""
					a.state.State = "running"
					a.state.Stage = "ready"
					a.state.StartedAt = nil
					a.state.Error = ""
					a.state.Detail = ""
					a.state.CooldownUntil = nil
					a.state.UpdatedAt = time.Now().UTC()
					a.lastUse = time.Now()
					becameReady = true
					close(p.ready)
					// Reset consecutive crash counter once the deployment stays up for 15s of stable operation.
					gen := p.generation
					go func() {
						select {
						case <-p.done:
						case <-time.After(15 * time.Second):
							a.mu.Lock()
							resetCount := false
							if a.engine != nil && a.engine.generation == gen && a.state.State == "running" && a.state.FailureCount != 0 {
								a.state.FailureCount = 0
								resetCount = true
							}
							a.mu.Unlock()
							if resetCount {
								a.root().notifyEventSubscribers()
							}
						}
					}()
					totalMs := time.Since(started).Milliseconds()
					probeToReadyMs := totalMs
					if firstProbeMs >= 0 {
						probeToReadyMs = totalMs - firstProbeMs
					}
					slog.Info("runtime.ready", "traceId", traceRoot(trace), "generation", p.generation, "durationMs", totalMs, "firstProbeMs", firstProbeMs, "probeToReadyMs", probeToReadyMs, "polls", polls)
				}
				a.mu.Unlock()
				if becameReady {
					a.root().notifyEventSubscribers()
				}
				return
			}
		}
	}
}

func traceRoot(trace string) string {
	if validTraceparent(trace) {
		return trace[3:35]
	}
	return trace
}
