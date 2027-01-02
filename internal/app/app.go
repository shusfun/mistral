package app

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/shusfun/mistral/internal/auth"
	"github.com/shusfun/mistral/internal/catalog"
	"github.com/shusfun/mistral/internal/store"
)

var Version = "v0.2.15"
var SupplementRepository = ""
var SupplementTagPrefix = "runtime-"
var UpdatePublicKey = ""

const defaultIdleMinutes = 10

var ErrUserCancelled = errors.New("user_cancelled")

type networkConnContextKey struct{}

func markNetworkConnContext(ctx context.Context) context.Context {
	return context.WithValue(ctx, networkConnContextKey{}, true)
}

type FailureRecord struct {
	Code     string    `json:"code"`
	Category string    `json:"category,omitempty"`
	Summary  string    `json:"summary,omitempty"`
	Detail   string    `json:"detail,omitempty"`
	ExitCode int       `json:"exit_code,omitempty"`
	LogTail  string    `json:"log_tail,omitempty"`
	Time     time.Time `json:"time"`
}

type Config struct {
	Theme                 string                `json:"theme"`
	Deployments           []Deployment          `json:"deployments,omitempty"`
	Tuning                Tuning                `json:"tuning"`
	Token                 string                `json:"-"`
	Language              string                `json:"language"`
	Backend               string                `json:"backend"`
	Model                 string                `json:"model"`
	ModelVersion          string                `json:"model_version,omitempty"`
	PreviousModel         string                `json:"previous_model"`
	PreviousModelVersion  string                `json:"previous_model_version,omitempty"`
	AutoStart             bool                  `json:"auto_start"`
	IdleMinutes           int                   `json:"idle_minutes"`
	Mirrors               []string              `json:"mirrors"`
	Engine                string                `json:"engine"`
	PreviousEngine        string                `json:"previous_engine"`
	EngineVersion         string                `json:"engine_version"`
	AllowedExtensions     []string              `json:"allowed_extensions,omitempty"`
	MaxRunningDeployments int                   `json:"max_running_deployments,omitempty"`
	Channels              []Channel             `json:"channels,omitempty"`
	RouteOrder            []string              `json:"route_order,omitempty"`
	ColdStartFastlane     bool                  `json:"cold_start_fastlane"`
	CacheFallbackAny      bool                  `json:"cache_fallback_any"`
	DefaultTargetLang     string                `json:"default_target_lang,omitempty"`
	ProtectedTerms        []string              `json:"protected_terms,omitempty"`
	GlossaryCurate        *GlossaryCurateConfig `json:"glossary_curate,omitempty"`
	CacheBudgetBytes      int64                 `json:"cache_budget_bytes,omitempty"`
	CloudImageConfirmed   bool                  `json:"-"` // 只在内存里记，每次启动重新询问一次（主人拍板）
}

type State struct {
	State         string         `json:"state"`
	Stage         string         `json:"stage,omitempty"`
	StartedAt     *time.Time     `json:"started_at,omitempty"`
	EstimatedMs   int64          `json:"estimated_ms,omitempty"`
	CooldownUntil *time.Time     `json:"cooldown_until,omitempty"`
	FailureCount  int            `json:"failure_count,omitempty"`
	LastFailure   *FailureRecord `json:"last_failure,omitempty"`
	Backend       string         `json:"backend"`
	Model         string         `json:"model"`
	Revision      string         `json:"revision"`
	Error         string         `json:"error,omitempty"`
	Warning       string         `json:"warning,omitempty"`
	Detail        string         `json:"detail,omitempty"`
	UpdatedAt     time.Time      `json:"updated_at"`
	Active        int            `json:"active"`
	Requests      int            `json:"requests"`
	DegradedCPU   bool           `json:"degraded_cpu,omitempty"`
}

type Operation struct {
	Prepare      *PrepareRequest `json:"prepare,omitempty"`
	PrepareKey   string          `json:"prepare_key,omitempty"`
	SpanTrace    string          `json:"span_trace,omitempty"`
	DeploymentID string          `json:"deployment_id,omitempty"`
	Repository   string          `json:"repository,omitempty"`
	Detail       string          `json:"detail,omitempty"`
	AssetKind    string          `json:"asset_kind,omitempty"`
	AssetID      string          `json:"asset_id,omitempty"`
	Backend      string          `json:"backend,omitempty"`
	Source       string          `json:"source,omitempty"`
	ID           string          `json:"id"`
	Kind         string          `json:"kind"`
	State        string          `json:"state"`
	Progress     int64           `json:"progress"`
	Total        int64           `json:"total"`
	Step         string          `json:"step"`
	Error        string          `json:"error,omitempty"`
	TraceID      string          `json:"trace_id"`
	UpdatedAt    time.Time       `json:"updated_at"`
	// StartedAt 任务开始时刻；本字段之前落盘的旧记录为空，界面显示「未知」。
	StartedAt *time.Time `json:"started_at,omitempty"`
}

type Installed struct {
	catalog.Asset
	Path string `json:"path"`
}

type persistedState struct {
	Config     Config      `json:"config"`
	Installed  []Installed `json:"installed"`
	Operations []Operation `json:"operations"`
}

type App struct {
	parent                  *App
	deploymentID            string
	deployments             map[string]*App
	mu                      sync.Mutex
	persist                 sync.Mutex
	persistClosed           bool
	lifecycle               sync.Mutex
	taskStart               sync.Mutex
	resourceQueue           chan struct{}
	addr, dataDir, statePath string
	secretsPath              string
	storage                  StorageDirs
	config                  Config
	state                   State
	installed               []Installed
	operations              []Operation
	cancels                 map[string]context.CancelFunc
	engine                  *engineProcess
	backendDecision         *BackendDecision
	unsupportedEngineMemory engineMemoryProfile
	tokenizerAttempted      map[string]bool
	runtimeLog              *ringLogBuffer
	lastUse                 time.Time
	closed                  chan struct{}
	closeOnce               sync.Once
	instanceID              string
	client                  *http.Client
	catalog                 catalog.Client
	dataLock                *DataDirLock
	recoveredFromBackup     bool
	freshState              bool
	reauthRequired          bool
	reauthReason            string
	lastStateHash           [32]byte
	hasStateHash            bool
	lastSecretsHash         [32]byte
	hasSecretsHash          bool
	activeSSE               atomic.Int64
	evictedDeployments      []string
	store                   *store.Store
	stats                   *translationStats
	glossaryMu              sync.Mutex
	glossaryByLang          map[string]*glossaryLangIndex
	curateMu                sync.Mutex
	curateRunning           bool
	curateWakeCh            chan struct{}
	curateLastSkip          string
	curateLastSkipAt        time.Time
	ocr                     *OCRSupervisor
	warmupPending           bool
	localSem                *prioritySemaphore
	channelLimiters         map[string]*cloudChannelLimiter
	breakers                *breakerRegistry
	streamMu                sync.Mutex
	streamQueues            map[string]*streamPlaces
	tabMu                   sync.Mutex
	tabSessions             map[int]*tabSessionEntry
	pairingMu               sync.Mutex
	pairRate                *pairRateState
	pendingPairings         map[string]*PairingTicket
	clientPresence          map[string]*clientPresenceEntry
	uiAuthMu                sync.Mutex
	uiTickets               map[string]uiTicketEntry
	uiSessions              map[string]uiSessionEntry
	authStore               *auth.Store
	eventsMu                sync.Mutex
	eventSubs               map[chan struct{}]struct{}
	lastOpNotify            time.Time
	opNotifyPending         bool
	hub                     *sseHub
	tempStorageCache        statusCacheEntry[TempStorageSummary]
	storeStatusCache        statusCacheEntry[store.StoreStatus]
	deployFPMu              sync.Mutex
	deployFPCache           map[string]string
	tempScanCount           atomic.Int64
	storeStatusCount        atomic.Int64
	extensionBundleVer      string
	extensionInstallDir     string
}

var authStoreOptionsForTest func(*auth.Options)

func randomToken() string {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

// New constructs the Berth-managed mistral core App for loopback addr and data dir.
func New(addr, dir string) (*App, error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil || net.ParseIP(host) == nil || !net.ParseIP(host).IsLoopback() {
		return nil, errors.New("loopback_required")
	}
	dir, err = resolveDataDir(dir)
	if err != nil {
		return nil, err
	}
	storage := ResolveStorageDirs(dir)
	if err = os.MkdirAll(storage.Hot, 0700); err != nil {
		return nil, err
	}
	a := &App{
		addr:         addr,
		dataDir:      dir,
		storage:      storage,
		statePath:    filepath.Join(storage.Hot, "state.json"),
		secretsPath:  filepath.Join(storage.Hot, secretsFileName),
		cancels:      map[string]context.CancelFunc{},
		deployments:  map[string]*App{},
		uiTickets:    map[string]uiTicketEntry{},
		uiSessions:   map[string]uiSessionEntry{},
		runtimeLog:   newRingLogBuffer(defaultRingLogCapacity),
		closed:       make(chan struct{}),
		curateWakeCh: make(chan struct{}, 1),
		client:       &http.Client{},
		state:        State{State: "stopped", UpdatedAt: time.Now().UTC()},
	}
	a.catalog = catalog.Client{HTTP: &http.Client{Timeout: 30 * time.Second}, SupplementTagPrefix: SupplementTagPrefix}
	a.instanceID = randomToken()[:16]
	a.resourceQueue = make(chan struct{}, 1)
	a.config = Config{
		Token:             randomToken(),
		Backend:           "auto",
		Model:             catalog.DefaultModel,
		AutoStart:         true,
		IdleMinutes:       defaultIdleMinutes,
		RouteOrder:        []string{"local"},
		ColdStartFastlane: true,
		CacheFallbackAny:  true,
	}
	a.breakers = a.newBoundBreakerRegistry()

	loaded, err := a.loadInitialState(storage)
	if err != nil {
		return nil, err
	}
	authOpts := auth.Options{OnEnd: a.onClientGrantEnded}
	if authStoreOptionsForTest != nil {
		authStoreOptionsForTest(&authOpts)
	}
	authStore, err := auth.Open(storage.Hot, authOpts)
	if err != nil {
		return nil, err
	}
	a.authStore = authStore
	openSucceeded := false
	defer func() {
		if !openSucceeded && a.authStore != nil {
			_ = a.authStore.Close()
			a.authStore = nil
		}
	}()
	if loaded.secretsReset {
		a.reauthRequired = true
		a.reauthReason = loaded.secretsResetReason
	}
	needsSave := false
	a.applyConfigDefaults()
	a.restoreDeployments()
	for i := range a.operations {
		if a.operations[i].State == "running" {
			a.operations[i].State = "interrupted"
			a.operations[i].Error = "manager_restarted"
			needsSave = true
		}
	}
	cleanupStartupStagingDirs(storage)

	currentSecHash, secHashErr := secretsDigest(secretsFromConfig(a.config))
	secretsNeedsSave := !loaded.hasSecretsFile || loaded.secretsRecoveredFromBackup ||
		loaded.secretsReset || !loaded.hasSecretsHash || secHashErr != nil || loaded.secretsHash != currentSecHash
	if secretsNeedsSave {
		if loaded.secretsReset && !loaded.secretsArchived {
			_, _ = archiveUnreadableSecrets(a.secretsPath)
		}
		if err = a.saveSecretsLocked(); err != nil {
			return nil, err
		}
	} else {
		a.lastSecretsHash = currentSecHash
		a.hasSecretsHash = true
	}

	currentStateHash, stateHashErr := a.stateDigest(a.config, a.installed, a.operations)
	stateNeedsSave := a.freshState || a.recoveredFromBackup || loaded.pathsChanged ||
		needsSave || !loaded.hasStateHash || stateHashErr != nil || loaded.stateHash != currentStateHash
	if stateNeedsSave {
		if err = a.saveStateLocked(true); err != nil {
			return nil, err
		}
	} else {
		a.lastStateHash = currentStateHash
		a.hasStateHash = true
	}

	openSucceeded = true
	return a, nil
}

func cloneConfig(cfg Config) Config {
	cp := cfg
	cp.Deployments = append([]Deployment(nil), cfg.Deployments...)
	cp.Mirrors = append([]string(nil), cfg.Mirrors...)
	cp.AllowedExtensions = append([]string(nil), cfg.AllowedExtensions...)
	cp.Channels = cloneChannels(cfg.Channels)
	cp.RouteOrder = append([]string(nil), cfg.RouteOrder...)
	cp.ProtectedTerms = append([]string(nil), cfg.ProtectedTerms...)
	if cfg.GlossaryCurate != nil {
		gc := *cfg.GlossaryCurate
		cp.GlossaryCurate = &gc
	}
	return cp
}

// persistConfigChange clones live config under persist lock, runs prepare against
// the clone, persists to disk, and invokes commit on live config ONLY after the
// disk write succeeds. Returning changed=false skips writing to disk.
func (a *App) persistConfigChange(prepare func(cfg *Config) (changed bool, commit func(live *Config), err error)) (bool, error) {
	root := a.root()
	if root.parent != nil {
		return false, nil
	}
	root.persist.Lock()
	defer root.persist.Unlock()
	if root.persistClosed {
		return false, nil
	}

	root.mu.Lock()
	cfgCopy := cloneConfig(root.config)
	installedCopy := append([]Installed(nil), root.installed...)
	opsCopy := append([]Operation(nil), root.operations...)
	root.mu.Unlock()

	changed, commit, err := prepare(&cfgCopy)
	if err != nil || !changed {
		return false, err
	}
	if err := root.writePersistedStateLocked(cfgCopy, installedCopy, opsCopy); err != nil {
		return false, err
	}
	root.mu.Lock()
	if commit != nil {
		commit(&root.config)
	}
	root.mu.Unlock()
	return true, nil
}

func (a *App) root() *App {
	if a.parent != nil {
		return a.parent
	}
	return a
}

func (a *App) AttachLock(lock *DataDirLock) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.dataLock != nil && a.dataLock != lock {
		a.dataLock.Release()
	}
	a.dataLock = lock
}

func (a *App) token() string         { a.mu.Lock(); defer a.mu.Unlock(); return a.config.Token }
func (a *App) Done() <-chan struct{} { return a.closed }
func (a *App) Closed() <-chan struct{} { return a.closed }
func (a *App) Address() string       { return a.addr }
func (a *App) DataDir() string       { return a.dataDir }
func (a *App) Language() string      { a.mu.Lock(); defer a.mu.Unlock(); return a.config.Language }
func (a *App) stateSnapshot() State  { a.mu.Lock(); defer a.mu.Unlock(); return a.state }

func (a *App) SetLanguage(l string) error {
	if l != "zh-CN" && l != "en-US" {
		return errors.New("invalid_language")
	}
	a.mu.Lock()
	a.config.Language = l
	a.mu.Unlock()
	return a.save()
}

func (a *App) Mirrors() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.config.Mirrors...)
}

func (a *App) CompletedOperation(id string) (Operation, bool) {
	a.mu.Lock()
	for _, op := range a.operations {
		if op.ID == id {
			a.mu.Unlock()
			return op, op.State == "success" || op.State == "failed" || op.State == "cancelled"
		}
	}
	a.mu.Unlock()
	for _, child := range a.children() {
		if op, ok := child.CompletedOperation(id); ok {
			return op, true
		}
	}
	return Operation{}, false
}

func (a *App) cancelOperation(id string) bool {
	a.mu.Lock()
	cancel := a.cancels[id]
	a.mu.Unlock()
	if cancel != nil {
		slog.Info("operation.cancel", "traceId", traceRoot(a.operationTrace(id)), "operation", id)
		cancel()
		return true
	}
	for _, child := range a.children() {
		if child.cancelOperation(id) {
			return true
		}
	}
	return false
}

func (a *App) String() string { return fmt.Sprintf("mistral %s", Version) }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]any{"error": map[string]string{"code": code}})
}

func decode(w http.ResponseWriter, r *http.Request, v any) error {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return err
	}
	var extra any
	if err := d.Decode(&extra); !errors.Is(err, io.EOF) {
		return errors.New("trailing_json")
	}
	return nil
}
