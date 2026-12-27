package app

import (
	"context"
	"net"
	"time"
)

func (a *App) stopEngine() {
	a.stop(false)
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
	a.root().notifyEventSubscribers()
	terminateProcess(p.cmd)
	select {
	case <-p.done:
	case <-time.After(5 * time.Second):
		_ = p.cmd.Process.Kill()
		<-p.done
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
	a.root().notifyEventSubscribers()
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
	stoppingChanged := false
	if p != nil && a.state.State != "stopping" {
		a.state.State = "stopping"
		stoppingChanged = true
	}
	a.mu.Unlock()
	if stoppingChanged {
		a.root().notifyEventSubscribers()
	}
	if p != nil && p.cmd != nil {
		terminateProcess(p.cmd)
		select {
		case <-p.done:
		case <-time.After(5 * time.Second):
			_ = p.cmd.Process.Kill()
			<-p.done
		}
	}
	a.mu.Lock()
	changed := a.engine != nil ||
		a.state.State != "stopped" ||
		a.state.Stage != "" ||
		a.state.StartedAt != nil ||
		a.state.Error != "" ||
		a.state.Detail != ""
	a.engine = nil
	if changed {
		a.state.State = "stopped"
		a.state.Stage = ""
		a.state.StartedAt = nil
		a.state.Error = ""
		a.state.Detail = ""
		a.state.UpdatedAt = time.Now().UTC()
	}
	a.mu.Unlock()
	if changed {
		a.root().notifyEventSubscribers()
	}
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
			notify := a.state.State != "cooldown"
			a.state.State = "cooldown"
			a.mu.Unlock()
			if notify {
				a.root().notifyEventSubscribers()
			}
			return "cooldown"
		}
		a.state.CooldownUntil = nil
	}
	a.mu.Unlock()
	dec, enginePath, _ := a.resolveBackendDecision(context.Background())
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
			notify := a.state.State != "cooldown"
			a.state.State = "cooldown"
			a.mu.Unlock()
			if notify {
				a.root().notifyEventSubscribers()
			}
			return "cooldown"
		}
		a.state.CooldownUntil = nil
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
	a.root().notifyEventSubscribers()

	go func() {
		bgCtx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		err := a.ensureEngine(bgCtx, trace)
		if err != nil {
			a.mu.Lock()
			a.warmupPending = false
			failed := false
			if a.engine == nil && a.state.State == "loading" {
				a.state.State = "failed"
				a.state.Error = err.Error()
				a.state.UpdatedAt = time.Now().UTC()
				failed = true
			}
			a.mu.Unlock()
			if failed {
				a.root().notifyEventSubscribers()
			}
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
	if a.config.IdleMinutes <= 0 || a.engine == nil || a.state.State != "running" || a.state.Active > 0 {
		return false
	}
	for _, op := range a.operations {
		if op.State == "running" {
			return false
		}
	}
	return time.Since(a.lastUse) > time.Duration(a.config.IdleMinutes)*time.Minute
}
