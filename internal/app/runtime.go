package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type engineProcess struct {
	cmd        *exec.Cmd
	done       chan struct{}
	ready      chan struct{}
	err        error
	target     string
	generation string
	modelID    string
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
			a.state.State = "cooldown"
			a.mu.Unlock()
			a.lifecycle.Unlock()
			return errors.New("runtime_cooldown")
		}
		a.state.CooldownUntil = nil
	}
	p := a.engine
	if p == nil {
		a.mu.Unlock()
		dec, path, effectiveTuning := a.resolveBackendDecision(ctx)
		a.mu.Lock()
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
			return errors.New("install_engine_and_model_first")
		}
		if _, err := os.Stat(path); err != nil {
			a.recordEngineFailureLocked("engine_missing", err.Error(), 0, "", false)
			a.mu.Unlock()
			a.lifecycle.Unlock()
			return errors.New("engine_missing")
		}
		if _, err := os.Stat(modelPath); err != nil {
			a.recordEngineFailureLocked("model_not_installed", err.Error(), 0, "", false)
			a.mu.Unlock()
			a.lifecycle.Unlock()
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
		args := buildEngineArgs(a.dataDir, port, backend, model, modelPath, in, tuning, useMemoryOptions)
		cmd := exec.Command(path, args...)
		setProcess(cmd)
		cmd.Dir = filepath.Dir(path)
		cmd.Env = engineEnvironment(backend, a.dataDir)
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
		a.state.Detail = ""
		a.state.UpdatedAt = now
		a.mu.Unlock()
		slog.Info("runtime.start", "traceId", traceRoot(trace), "generation", p.generation, "backend", backend, "model", model, "durationMs", time.Since(launchStarted).Milliseconds())
		go a.watchEngineExit(p, cmd, release, rlog, memoryProfile, useMemoryOptions, trace, backend, model)
		go a.readiness(p, trace)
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

func (a *App) watchEngineExit(p *engineProcess, cmd *exec.Cmd, release func(), rlog *ringLogBuffer, memoryProfile engineMemoryProfile, useMemoryOptions bool, trace, backend, model string) {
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
		} else {
			a.state.Stage = ""
			a.state.StartedAt = nil
			a.state.UpdatedAt = time.Now().UTC()
		}
	}
	close(p.done)
	a.mu.Unlock()
	slog.Info("runtime.exit", "traceId", traceRoot(trace), "generation", p.generation, "failed", unexpected, "exitCode", exitCode)
}

func (a *App) readiness(p *engineProcess, trace string) {
	started := time.Now()
	timer := time.NewTimer(5 * time.Minute)
	defer timer.Stop()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	fastProbe := time.NewTimer(5 * time.Second)
	defer fastProbe.Stop()
	c := http.Client{Timeout: 2 * time.Second}
	polls := 0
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
				if a.engine == p && a.state.State == "loading" && a.state.Stage == "starting_process" {
					a.state.Stage = "loading_weights"
					a.state.UpdatedAt = time.Now().UTC()
				}
				a.mu.Unlock()
			}
			// Guard against port takeover if our child already exited before readiness completed (M-S29).
			select {
			case <-p.done:
				return
			default:
			}
			req, reqErr := http.NewRequestWithContext(context.Background(), http.MethodGet, p.target+"/v1/models", nil)
			if reqErr != nil {
				continue
			}
			req.Header.Set("traceparent", trace)
			resp, err := c.Do(req)
			if err != nil {
				continue
			}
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
				close(p.ready)
				// Reset consecutive crash counter once the deployment stays up for 15s of stable operation.
				gen := p.generation
				go func() {
					select {
					case <-p.done:
					case <-time.After(15 * time.Second):
						a.mu.Lock()
						if a.engine != nil && a.engine.generation == gen && a.state.State == "running" {
							a.state.FailureCount = 0
						}
						a.mu.Unlock()
					}
				}()
				slog.Info("runtime.ready", "traceId", traceRoot(trace), "generation", p.generation, "durationMs", time.Since(started).Milliseconds(), "polls", polls)
			}
			a.mu.Unlock()
			return
		}
	}
}

func traceRoot(trace string) string {
	if validTraceparent(trace) {
		return trace[3:35]
	}
	return trace
}

func (a *App) stopEngine() {
	a.stop(false)
}

func (a *App) stopProcessAndReset(p *engineProcess) {
	if p != nil {
		terminateProcess(p.cmd)
		select {
		case <-p.done:
		case <-time.After(5 * time.Second):
			_ = p.cmd.Process.Kill()
			<-p.done
		}
	}
	a.mu.Lock()
	a.engine = nil
	a.state.State = "stopped"
	a.state.Stage = ""
	a.state.StartedAt = nil
	a.state.Error = ""
	a.state.Detail = ""
	a.state.UpdatedAt = time.Now().UTC()
	a.mu.Unlock()
}

func (a *App) stopIfInactive() bool {
	a.lifecycle.Lock()
	defer a.lifecycle.Unlock()
	a.mu.Lock()
	if a.engine == nil || a.state.Active > 0 {
		a.mu.Unlock()
		return false
	}
	p := a.engine
	a.state.State = "stopping"
	a.mu.Unlock()
	a.stopProcessAndReset(p)
	return true
}

// stop transitions current runtime state to "stopped" without erasing LastFailure history (M-R5).
func (a *App) stop(onlyIdle bool) {
	a.lifecycle.Lock()
	defer a.lifecycle.Unlock()
	a.mu.Lock()
	if onlyIdle && !a.isIdle() {
		a.mu.Unlock()
		return
	}
	p := a.engine
	if p != nil {
		a.state.State = "stopping"
	}
	a.mu.Unlock()
	a.stopProcessAndReset(p)
}

var idleLoopInterval = 15 * time.Second

func (a *App) idleLoop() {
	t := time.NewTicker(idleLoopInterval)
	defer t.Stop()
	for {
		select {
		case <-a.closed:
			return
		case <-t.C:
			for _, child := range a.children() {
				child.stop(true)
			}
			a.mu.Lock()
			idle := a.isIdle()
			a.mu.Unlock()
			if idle {
				a.stop(true)
			}
		}
	}
}

func isProcessReady(p *engineProcess) bool {
	if p == nil {
		return false
	}
	select {
	case <-p.ready:
		return true
	default:
		return false
	}
}

func (a *App) isEngineReady() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return isProcessReady(a.engine) && a.state.State == "running"
}

// triggerAsyncWarmup atomically transitions stopped state to loading before launching background startup,
// eliminating any race window where /api/v1/status still reports stopped after warmup was triggered.
func (a *App) triggerAsyncWarmup(trace string) string {
	if a.parent != nil {
		installed := a.parent.installedSnapshot()
		a.mu.Lock()
		a.installed = installed
		a.mu.Unlock()
	}
	if a.root().isUpdating() {
		return "manager_updating"
	}
	a.mu.Lock()
	if isProcessReady(a.engine) && a.state.State == "running" {
		a.mu.Unlock()
		return "running"
	}
	if a.engine != nil || a.warmupPending {
		a.mu.Unlock()
		return "loading"
	}
	if a.state.CooldownUntil != nil {
		if time.Now().UTC().Before(*a.state.CooldownUntil) {
			a.state.State = "cooldown"
			a.mu.Unlock()
			return "cooldown"
		}
		a.state.CooldownUntil = nil
	}
	a.mu.Unlock()
	dec, enginePath, _ := a.resolveBackendDecision(context.Background())
	a.mu.Lock()
	if a.engine != nil || a.warmupPending {
		a.mu.Unlock()
		return "loading"
	}
	backend := dec.Backend
	in, modelOK := a.modelLocked(a.config.Model, a.config.ModelVersion)
	if enginePath == "" || !modelOK || in.Path == "" {
		a.mu.Unlock()
		return "install_engine_and_model_first"
	}
	now := time.Now().UTC()
	a.warmupPending = true
	a.state.State = "loading"
	a.state.Stage = "starting_process"
	a.state.StartedAt = &now
	a.state.EstimatedMs = estimatedLoadMs(in.Size, backend)
	a.state.Backend = backend
	a.state.Model = a.config.Model
	a.state.Revision = in.Version + ":" + in.SHA256
	a.state.Error = ""
	a.state.Detail = ""
	a.state.UpdatedAt = now
	a.mu.Unlock()

	go func() {
		bgCtx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		err := a.ensureEngine(bgCtx, trace)
		if err != nil {
			a.mu.Lock()
			a.warmupPending = false
			if a.engine == nil && a.state.State == "loading" {
				a.state.State = "failed"
				a.state.Error = err.Error()
				a.state.UpdatedAt = time.Now().UTC()
			}
			a.mu.Unlock()
		}
	}()
	return "loading"
}

func freePort() (int, error) {
	l, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		return 0, e
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port, nil
}

// Caller holds mu.
func (a *App) isIdle() bool {
	if a.config.IdleMinutes <= 0 || a.engine == nil || a.state.State != "running" || a.state.Active != 0 {
		return false
	}
	for _, op := range a.operations {
		if op.State == "running" {
			return false
		}
	}
	return time.Since(a.lastUse) > time.Duration(a.config.IdleMinutes)*time.Minute
}
