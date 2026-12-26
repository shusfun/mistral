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

var Version = "v0.2.12"
var UpdateRepository = ""
var SupplementRepository = ""
var SupplementTagPrefix = "runtime-"
var UpdatePublicKey = ""

var ErrUserCancelled = errors.New("user_cancelled")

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
	HighestSeenVersion    string                `json:"highest_seen_version,omitempty"`
	UpdateReleaseEpoch    int                   `json:"update_release_epoch,omitempty"`
	Channels              []Channel             `json:"channels,omitempty"`
	RouteOrder            []string              `json:"route_order,omitempty"`
	ColdStartFastlane     bool                  `json:"cold_start_fastlane"`
	CacheFallbackAny      bool                  `json:"cache_fallback_any"`
	DefaultTargetLang     string                `json:"default_target_lang,omitempty"`
	ProtectedTerms        []string              `json:"protected_terms,omitempty"`
	GlossaryCurate        *GlossaryCurateConfig `json:"glossary_curate,omitempty"`
	CacheBudgetBytes      int64                 `json:"cache_budget_bytes,omitempty"`
	ScreenshotHotkey      string                `json:"screenshot_hotkey,omitempty"`
	LaunchAtLogin         bool                  `json:"launch_at_login,omitempty"`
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
	Config             Config      `json:"config"`
	Installed          []Installed `json:"installed"`
	Operations         []Operation `json:"operations"`
	LastCheckedAt      string      `json:"last_checked_at,omitempty"`
	LastCheckedVersion string      `json:"last_checked_version,omitempty"`
}

type App struct {
	parent                   *App
	deploymentID             string
	deployments              map[string]*App
	desktop                  Desktop
	mu                       sync.Mutex
	persist                  sync.Mutex
	lifecycle                sync.Mutex
	taskStart                sync.Mutex
	resourceQueue            chan struct{}
	addr, dataDir, statePath string
	secretsPath              string
	config                   Config
	state                    State
	installed                []Installed
	operations               []Operation
	cancels                  map[string]context.CancelFunc
	engine                   *engineProcess
	backendDecision          *BackendDecision
	unsupportedEngineMemory  engineMemoryProfile
	tokenizerAttempted       map[string]bool
	runtimeLog               *ringLogBuffer
	lastUse                  time.Time
	closed                   chan struct{}
	closeOnce                sync.Once
	instanceID               string
	client                   *http.Client
	catalog                  catalog.Client
	dataLock                 *DataDirLock
	exchangeCodes            map[string]exchangeTicket
	lastBrowserOpen          time.Time
	recoveredFromBackup      bool
	freshState               bool
	updating                 bool
	pluginMode               bool
	pluginBootstrapKey       string
	reauthRequired           bool
	reauthReason             string
	credentialsPending       string
	secretsReadOnly          bool
	hasPendingSecrets        bool
	pendingSecrets           persistedSecrets
	pendingSecretsMask       secretFieldPresence
	credMigrateWG            sync.WaitGroup
	lastStateHash            [32]byte
	hasStateHash             bool
	lastSecretsHash          [32]byte
	hasSecretsHash           bool
	lastCheckedAt            string
	lastCheckedVersion       string
	activeSSE                atomic.Int64
	evictedDeployments       []string
	store                    *store.Store
	stats                    *translationStats
	glossaryMu               sync.Mutex
	glossaryByLang           map[string]*glossaryLangIndex
	curateMu                 sync.Mutex
	curateRunning            bool
	curateWakeCh             chan struct{}
	curateLastSkip           string
	curateLastSkipAt         time.Time
	ocr                      *OCRSupervisor
	warmupPending            bool
	localSem                 *prioritySemaphore
	channelLimiters          map[string]*cloudChannelLimiter
	breakers                 *breakerRegistry
	streamMu                 sync.Mutex
	streamQueues             map[string]*streamPlaces
	tabMu                    sync.Mutex
	tabSessions              map[int]*tabSessionEntry
	pairingMu                sync.Mutex
	pairRate                 *pairRateState
	pendingPairings          map[string]*PairingTicket
	clientPresence           map[string]*clientPresenceEntry
	authStore                *auth.Store
	pendingScopeMigrations   []store.LegacyScopeMapping
	eventsMu                 sync.Mutex
	eventSubs                map[chan struct{}]struct{}
	lastOpNotify             time.Time
	opNotifyPending          bool
	hub                      *sseHub
	tempStorageCache         statusCacheEntry[TempStorageSummary]
	storeStatusCache         statusCacheEntry[store.StoreStatus]
	updateStatusCache        statusCacheEntry[map[string]any]
	deployFPMu               sync.Mutex
	deployFPCache            map[string]string
	tempScanCount            atomic.Int64
	storeStatusCount         atomic.Int64
	extensionBundleVer       string
	extensionInstallDir      string
}

var authStoreOptionsForTest func(*auth.Options)

func randomToken() string {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

func New(addr, dir string) (*App, error) {
	return newApp(addr, dir, false)
}

// NewPlugin constructs an App already isolated in plugin mode before loading or persisting credentials.
func NewPlugin(addr, dir string) (*App, error) {
	return newApp(addr, dir, true)
}

func newApp(addr, dir string, pluginMode bool) (*App, error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil || net.ParseIP(host) == nil || !net.ParseIP(host).IsLoopback() {
		return nil, errors.New("loopback_required")
	}
	dir, err = resolveDataDir(dir)
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	defaultIdle := 30
	if pluginMode {
		defaultIdle = pluginDefaultIdleMinutes
	}
	a := &App{
		addr:          addr,
		dataDir:       dir,
		statePath:     filepath.Join(dir, "state.json"),
		secretsPath:   filepath.Join(dir, secretsFileName),
		cancels:       map[string]context.CancelFunc{},
		deployments:   map[string]*App{},
		exchangeCodes: map[string]exchangeTicket{},
		runtimeLog:    newRingLogBuffer(defaultRingLogCapacity),
		closed:        make(chan struct{}),
		curateWakeCh:  make(chan struct{}, 1),
		client:        &http.Client{},
		state:         State{State: "stopped", UpdatedAt: time.Now().UTC()},
		pluginMode:    pluginMode,
	}
	a.catalog = catalog.Client{HTTP: &http.Client{Timeout: 30 * time.Second}, SupplementTagPrefix: SupplementTagPrefix}
	a.instanceID = randomToken()[:16]
	a.resourceQueue = make(chan struct{}, 1)
	a.config = Config{
		Token:             randomToken(),
		Backend:           "auto",
		Model:             catalog.DefaultModel,
		AutoStart:         true,
		IdleMinutes:       defaultIdle,
		RouteOrder:        []string{"local"},
		ColdStartFastlane: true,
		CacheFallbackAny:  true,
	}
	a.breakers = a.newBoundBreakerRegistry()

	loaded, err := a.loadInitialState(dir, pluginMode)
	if err != nil {
		return nil, err
	}
	authOpts := auth.Options{OnEnd: a.onClientGrantEnded}
	if authStoreOptionsForTest != nil {
		authStoreOptionsForTest(&authOpts)
	}
	authStore, err := auth.Open(dir, authOpts)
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
	if len(loaded.legacyClientGrants) > 0 {
		if err := a.importLegacyClientGrants(loaded.legacyClientGrants); err != nil {
			return nil, err
		}
	}
	a.pendingScopeMigrations = loaded.scopeMappings
	if loaded.secretsReadOnly {
		a.secretsReadOnly = true
		a.credentialsPending = loaded.credRec.pendingReason
	}
	if loaded.hasPendingSecrets {
		a.hasPendingSecrets = true
		a.pendingSecrets = loaded.pendingSecrets
		a.pendingSecretsMask = loaded.pendingSecretsMask
	}
	if loaded.credRec.reset && !loaded.secretsReadOnly {
		a.reauthRequired = true
		a.reauthReason = loaded.credRec.reason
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
	if a.restorePendingRestart() {
		needsSave = true
	}
	cleanupStartupStaging(dir)
	// Non-reversible 3-step startup persistence (O6-MS2):
	// Step 1: Write secrets.json first (and .bak if valid previous exists).
	// On transient unreadable errors or pending plugin-mode migration, never overwrite secrets.json.
	targetSecSchema := secretsSchemaForMode(pluginMode)
	currentSecHash, secHashErr := secretsDigestForSchema(secretsFromConfig(a.config), targetSecSchema)
	secretsNeedsSave := !a.secretsReadOnly && (!loaded.hasSecretsFile || loaded.secretsRecoveredFromBackup || loaded.secretsFilledFromLegacy ||
		loaded.secretsMigrated || (loaded.secretsHadClientTokens && !loaded.hasPendingClientRefs) || loaded.credRec.reset || !loaded.hasSecretsHash || secHashErr != nil || loaded.secretsHash != currentSecHash)
	if !a.secretsReadOnly {
		if secretsNeedsSave {
			if loaded.credRec.reset && !loaded.secretsArchived {
				_, _ = archiveUnreadableSecrets(a.secretsPath)
			}
			if err = a.saveSecretsLocked(); err != nil {
				return nil, err
			}
			if !pluginMode && len(loaded.oldKeychainRefs) > 0 {
				hooks := getCredentialHooks()
				seen := map[legacyKeychainRef]bool{}
				for _, ref := range loaded.oldKeychainRefs {
					if seen[ref] {
						continue
					}
					seen[ref] = true
					if delErr := hooks.deleteKeychain(ref.svc, ref.account); delErr != nil {
						slog.Warn("credentials.keychain_delete_failed", "service", ref.svc, "account", ref.account, "reason", delErr.Error())
					}
				}
			}
		} else {
			a.lastSecretsHash = currentSecHash
			a.hasSecretsHash = true
		}
	}

	// Step 2: Atomically rewrite sanitized state.json (never carrying secret keys).
	// If the previous state.json on disk still holds legacy secret keys, skip copying it to state.json.bak.
	currentStateHash, stateHashErr := a.stateDigest(a.config, a.installed, a.operations, a.lastCheckedAt, a.lastCheckedVersion)
	stateNeedsSave := a.freshState || a.recoveredFromBackup || loaded.pathsChanged || loaded.legacyStateHadSecrets ||
		loaded.stateMigrated || needsSave || !loaded.hasStateHash || stateHashErr != nil || loaded.stateHash != currentStateHash
	if stateNeedsSave {
		if err = a.saveStateLocked(!loaded.legacyStateHadSecrets); err != nil {
			return nil, err
		}
	} else {
		a.lastStateHash = currentStateHash
		a.hasStateHash = true
	}

	// Step 3: If state.json.bak held legacy secret keys, overwrite it atomically with sanitized state.json.
	if loaded.legacyBakHadSecrets {
		if err = a.overwriteStateBackupWithSanitized(); err != nil {
			return nil, err
		}
	}
	if pluginMode {
		if err = a.ensurePluginBootstrapKey(); err != nil {
			return nil, err
		}
		if a.hasPendingSecrets {
			a.startPluginCredentialMigration()
		}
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
func (a *App) stateSnapshot() State  { a.mu.Lock(); defer a.mu.Unlock(); return a.state }

// SetPluginMode marks the app as managed by a host plugin lifecycle (e.g., Berth),
// isolating host resources, disabling self-update endpoints, and managing the
// ephemeral loopback bootstrap key for one-time management page login.
func (a *App) SetPluginMode(v bool) {
	a.mu.Lock()
	a.pluginMode = v
	if v && a.freshState && a.config.IdleMinutes == 30 {
		a.config.IdleMinutes = pluginDefaultIdleMinutes
	}
	a.mu.Unlock()
	if v {
		if err := a.ensurePluginBootstrapKey(); err != nil {
			slog.Warn("plugin.bootstrap_key_failed", "error", err)
		}
	} else {
		a.removePluginBootstrapKey()
	}
}

func (a *App) isPluginMode() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.pluginMode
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
