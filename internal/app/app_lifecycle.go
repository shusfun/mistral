package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

var UpdateTransaction string

var opErrorCodeRe = regexp.MustCompile(`^[a-z0-9_]+$`)

// health returns minimal liveness and instance identity when unauthenticated,
// omitting PID and update_transaction unless authorized or carrying matching X-Mistral-Update-Transaction (M-S15).
func (a *App) health(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	desktop := a.desktop
	a.mu.Unlock()
	ready := desktop == nil || desktop.Ready()
	status := 200
	if !ready {
		status = 503
	}
	activeOps := a.activeOperationCount()
	activeReqs := a.activeRequestCount()
	activeSSE := a.root().activeSSE.Load()
	resp := map[string]any{
		"ok":                     ready,
		"service":                "mistral",
		"version":                Version,
		"api_version":            clientAPIVersion,
		"min_client_api_version": minClientAPIVersion,
		"features":               serverFeatures(),
		"extension_version":      a.ExtensionBundleVersion(),
		"instance":               a.instance(),
		"busy":                   activeOps > 0 || activeReqs > 0 || activeSSE > 0,
		"active_operations":      activeOps,
		"active_requests":        activeReqs,
		"active_sse":             activeSSE,
	}
	root := a.root()
	root.mu.Lock()
	reauthReq := root.reauthRequired
	reauthReason := root.reauthReason
	credPending := root.credentialsPending
	root.mu.Unlock()
	a.mu.Lock()
	stState := a.state.State
	lastFail := a.state.LastFailure
	var decCopy *BackendDecision
	if a.backendDecision != nil {
		cp := *a.backendDecision
		decCopy = &cp
	}
	a.mu.Unlock()
	if reauthReq {
		resp["reauth_required"] = true
		if reauthReason != "" {
			resp["reauth_reason"] = reauthReason
		}
	}
	if credPending != "" {
		resp["credentials_pending"] = credPending
	}
	if decCopy != nil {
		resp["backend_decision"] = map[string]any{
			"backend":    decCopy.Backend,
			"quant":      decCopy.Quant,
			"downgraded": decCopy.Downgraded,
			"reason":     decCopy.Reason,
		}
	}
	if (stState == "failed" || stState == "cooldown") && lastFail != nil && lastFail.Summary != "" {
		resp["last_failure_category"] = lastFail.Category
		resp["last_failure_summary"] = lastFail.Summary
	}
	txHeader := r.Header.Get("X-Mistral-Update-Transaction")
	if a.authorized(r) || (UpdateTransaction != "" && txHeader != "" && txHeader == UpdateTransaction) {
		resp["pid"] = os.Getpid()
		resp["update_transaction"] = UpdateTransaction
	}
	writeJSON(w, status, resp)
}

func (a *App) instance() string { return a.instanceID }

func (a *App) Serve() error {
	l, err := net.Listen("tcp", a.addr)
	if err != nil {
		return err
	}
	return a.ServeListener(l)
}

func (a *App) ServeListener(l net.Listener) error {
	a.mu.Lock()
	hasLock := a.dataLock != nil
	a.mu.Unlock()
	if !hasLock {
		lock, err := AcquireDataDirLock(a.dataDir)
		if err != nil {
			_ = l.Close()
			return err
		}
		a.AttachLock(lock)
	}
	a.addr = l.Addr().String()
	if !a.isPluginMode() {
		_ = writeInstanceRecord(a.dataDir, a.addr, a.instanceID)
		_ = a.ensureTranslationStore()
	}

	srv := &http.Server{
		Handler:           a.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ConnContext:       a.connContext,
	}
	go func() {
		<-a.closed
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()
	go a.idleLoop()
	_ = a.ensureStats()
	go a.statsFlushLoop()
	go a.glossaryCurateLoop()
	slog.Info("mistral listening", "addr", l.Addr().String(), "platform", runtime.GOOS+"/"+runtime.GOARCH)
	err := srv.Serve(l)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (a *App) connContext(ctx context.Context, conn net.Conn) context.Context {
	return withPeerConnContext(markNetworkConnContext(ctx), conn)
}

// existingTranslationStore returns the translation store if already opened or present on disk,
// avoiding eager creation of translation.sqlite3 on idle plugin startup.
func (a *App) existingTranslationStore() (*store.Store, bool) {
	root := a.root()
	root.mu.Lock()
	if root.store != nil {
		st := root.store
		root.mu.Unlock()
		return st, true
	}
	dir := root.dataDir
	root.mu.Unlock()
	info, err := os.Stat(filepath.Join(dir, "translation.sqlite3"))
	if err != nil || info.IsDir() {
		return nil, false
	}
	return root.ensureTranslationStore(), true
}

func (a *App) Close() {
	a.closeOnce.Do(func() {
		a.removePluginBootstrapKey()
		close(a.closed)
		a.eventsMu.Lock()
		hub := a.hub
		a.eventsMu.Unlock()
		if hub != nil {
			hub.wake()
		}
		a.credMigrateWG.Wait()
		for _, child := range a.children() {
			child.stopEngine()
		}
		a.stopEngine()
		if a.ocr != nil {
			a.ocr.Stop()
		}
		a.mu.Lock()
		st := a.store
		a.store = nil
		authSt := a.authStore
		a.authStore = nil
		for _, c := range a.cancels {
			c()
		}
		lock := a.dataLock
		a.dataLock = nil
		a.mu.Unlock()
		a.flushStatsOnClose(st)
		if st != nil {
			_ = st.Close()
		}
		if authSt != nil {
			_ = authSt.Close()
		}
		_ = a.save()
		if lock != nil && !a.isPluginMode() {
			_ = removeInstanceRecordIfOwned(a.dataDir, os.Getpid())
		}
		if lock != nil {
			lock.Release()
		}
	})
}

const opProgressNotifyInterval = 100 * time.Millisecond

func (a *App) operation(kind, trace string, run func(context.Context, string) error) Operation {
	ctx, cancel := context.WithCancel(context.Background())
	now := time.Now().UTC()
	op := Operation{ID: randomToken()[:16], Kind: kind, State: "running", TraceID: trace, UpdatedAt: now, StartedAt: &now}
	a.mu.Lock()
	a.operations = append(a.operations, op)
	a.cancels[op.ID] = cancel
	if len(a.operations) > 50 {
		a.operations = a.operations[len(a.operations)-50:]
	}
	a.mu.Unlock()
	a.root().notifyEventSubscribers()
	_ = a.save()
	go func() {
		started := time.Now()
		slog.Info("operation.start", "traceId", traceRoot(trace), "operation", op.ID, "kind", kind)
		err := run(ctx, op.ID)
		slog.Info("operation.end", "traceId", traceRoot(trace), "operation", op.ID, "kind", kind, "durationMs", time.Since(started).Milliseconds(), "error", err)
		sanitizedDetail := ""
		if err != nil && !errors.Is(err, ErrPendingRestart) && !errors.Is(err, ErrAlreadyCurrent) && !errors.Is(err, ErrUserCancelled) && ctx.Err() == nil {
			sanitizedDetail = a.sanitizeDetail(err.Error())
		}
		a.changeOp(op.ID, func(o *Operation) {
			o.State = "success"
			if err != nil {
				if errors.Is(err, ErrAlreadyCurrent) {
					o.State = "success"
					o.Step = "already_current"
					o.Error = ""
					o.Detail = ""
					o.AssetKind = "update"
					if o.AssetID == "" {
						o.AssetID = Version
					}
					return
				}
				if errors.Is(err, ErrPendingRestart) {
					o.State = "pending_restart"
					o.Step = "ready_to_restart"
					o.Error = ""
					return
				}
				if errors.Is(err, ErrUserCancelled) || ctx.Err() != nil {
					o.State = "cancelled"
					o.Error = ""
					return
				}
				o.State = "failed"
				rawErr := err.Error()
				code, _, _ := strings.Cut(rawErr, ":")
				if controlledErrorCodeRe.MatchString(code) {
					o.Error = code
				} else {
					o.Error = "operation_failed"
				}
				if o.Error != rawErr {
					o.Detail = sanitizedDetail
				}
			}
		})
		a.mu.Lock()
		delete(a.cancels, op.ID)
		a.mu.Unlock()
		cancel()
		_ = a.save()
		if !errors.Is(err, ErrPendingRestart) && !errors.Is(err, ErrAlreadyCurrent) {
			a.notifyCompletion(op.ID)
		}
	}()
	return op
}

func (a *App) changeOp(id string, f func(*Operation)) {
	a.mu.Lock()
	changed := false
	urgent := false
	for i := range a.operations {
		if a.operations[i].ID == id {
			before := a.operations[i]
			beforeJSON, errBefore := json.Marshal(before)
			f(&a.operations[i])
			after := a.operations[i]
			afterJSON, errAfter := json.Marshal(after)
			if errBefore != nil || errAfter != nil || !bytes.Equal(beforeJSON, afterJSON) {
				a.operations[i].UpdatedAt = time.Now().UTC()
				changed = true
				if before.State != after.State ||
					before.Step != after.Step ||
					before.Error != after.Error ||
					before.Detail != after.Detail ||
					before.DeploymentID != after.DeploymentID ||
					before.Source != after.Source ||
					before.AssetKind != after.AssetKind ||
					before.AssetID != after.AssetID ||
					before.SpanTrace != after.SpanTrace ||
					before.PrepareKey != after.PrepareKey ||
					(after.Total > 0 && after.Progress >= after.Total) {
					urgent = true
				}
			}
		}
	}
	a.mu.Unlock()
	if !changed {
		return
	}
	root := a.root()
	if urgent {
		root.notifyEventSubscribers()
		return
	}
	root.eventsMu.Lock()
	now := time.Now()
	shouldNotify := root.lastOpNotify.IsZero() || now.Sub(root.lastOpNotify) >= opProgressNotifyInterval
	if shouldNotify {
		root.lastOpNotify = now
	} else if !root.opNotifyPending {
		// Trailing edge: a throttled progress update must still reach the UI if progress then stalls.
		root.opNotifyPending = true
		time.AfterFunc(opProgressNotifyInterval-now.Sub(root.lastOpNotify), func() {
			root.eventsMu.Lock()
			root.opNotifyPending = false
			root.lastOpNotify = time.Now()
			root.eventsMu.Unlock()
			root.notifyEventSubscribers()
		})
	}
	root.eventsMu.Unlock()
	if shouldNotify {
		root.notifyEventSubscribers()
	}
}

func (a *App) operationTrace(id string) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, op := range a.operations {
		if op.ID == id {
			if validTraceparent(op.SpanTrace) {
				return op.SpanTrace
			}
			return op.TraceID
		}
	}
	return ""
}

func (a *App) activeOperationCount() int {
	a.mu.Lock()
	total := 0
	for _, op := range a.operations {
		if op.State == "running" {
			total++
		}
	}
	a.mu.Unlock()
	if a.parent == nil {
		for _, child := range a.children() {
			child.mu.Lock()
			for _, op := range child.operations {
				if op.State == "running" {
					total++
				}
			}
			child.mu.Unlock()
		}
	}
	return total
}

func (a *App) activeRequestCount() int {
	a.mu.Lock()
	total := a.state.Active
	a.mu.Unlock()
	if a.parent == nil {
		for _, child := range a.children() {
			child.mu.Lock()
			total += child.state.Active
			child.mu.Unlock()
		}
	}
	return total
}

func (a *App) operationSnapshot() []Operation {
	a.mu.Lock()
	ops := append([]Operation(nil), a.operations...)
	a.mu.Unlock()
	if a.parent == nil {
		for _, child := range a.children() {
			child.mu.Lock()
			for _, op := range child.operations {
				op.DeploymentID = child.deploymentID
				ops = append(ops, op)
			}
			child.mu.Unlock()
		}
	}
	sort.SliceStable(ops, func(i, j int) bool { return ops[i].UpdatedAt.Before(ops[j].UpdatedAt) })
	if len(ops) > 200 {
		ops = ops[len(ops)-200:]
	}
	return ops
}
