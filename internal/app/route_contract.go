package app

import (
	"fmt"
	"net/http"
	"strings"
	"time"
)

//go:generate go run ../../scripts/gen_sidecar_contract.go

const (
	DefaultSidecarTimeout = 25 * time.Second
	LongSidecarTimeout    = 180 * time.Second
	ProbeSidecarTimeout   = 60 * time.Second
	RuntimeSidecarTimeout = 120 * time.Second

	RiskLocalRead   = "local_read"
	RiskEgressRead  = "egress_read"
	RiskLocalAction = "local_action"
	RiskMutation    = "mutation"

	PolicyAuto          = "auto"
	PolicyOncePerPlugin = "once_per_plugin"
	PolicyAlways        = "always"
)

var (
	// AllowedRuntimeActions is the single source of truth for both HTTP routes
	// (/api/v1/runtime/<action>) and the sidecar mistral.runtime.control method.
	AllowedRuntimeActions = []string{
		"start",
		"stop",
		"restart",
		"fallback-cpu",
		"rollback",
	}

	// Shared domain enums exported to berth/ui and extension/web via codegen.
	RouteStates       = []string{"ok", "cooldown", "half_open", "failed", "disabled"}
	ChannelKinds      = []string{"llm", "deepl"}
	ChannelProtocols  = []string{"auto", "openai_chat", "openai_responses", "anthropic", "gemini"}
	RuntimeBackends   = []string{"auto", "cpu", "cuda", "metal"}
	FallbackWebRoutes = []string{"translate", "local-models", "glossary"}
)

type sidecarMeta struct {
	method        string
	queryKeys     []string
	pathIDKey     string
	sendBody      bool
	timeout       time.Duration
	specialStatus bool
	title         string
	consequence   string
	risk          string
	confirmPolicy string
}

type coreRouteDef struct {
	httpMethod string
	muxPath    string
	public     bool
	adminOnly  bool
	handler    func(*App) http.HandlerFunc
	sidecar    *sidecarMeta
}

// SidecarMethodSpec describes one Berth sidecar RPC method derived from the
// Go core route table.
type SidecarMethodSpec struct {
	Method        string
	HTTPMethod    string
	Path          string
	QueryKeys     []string
	PathIDKey     string
	RuntimeRoute  bool
	SendBody      bool
	Timeout       time.Duration
	SpecialStatus bool
	Title         string
	Consequence   string
	Risk          string
	ConfirmPolicy string
}

func muxPathToSidecarPath(muxPath, pathIDKey string) string {
	if pathIDKey == "" {
		return muxPath
	}
	return strings.ReplaceAll(muxPath, "{"+pathIDKey+"}", "%s")
}

func runtimeControlSpec() SidecarMethodSpec {
	return SidecarMethodSpec{
		Method:        "mistral.runtime.control",
		HTTPMethod:    http.MethodPost,
		Path:          "/api/v1/runtime/%s",
		RuntimeRoute:  true,
		SendBody:      true,
		Timeout:       RuntimeSidecarTimeout,
		Title:         "控制本地推理引擎",
		Consequence:   "启动、停止、重启、回滚本地推理引擎或切换至 CPU 回退。",
		Risk:          RiskLocalAction,
		ConfirmPolicy: PolicyOncePerPlugin,
	}
}

// SidecarContract returns the canonical ordered list of all sidecar RPC methods
// derived directly from the core HTTP route table.
func SidecarContract() []SidecarMethodSpec {
	defs := coreRouteDefinitions()
	var reads, actions, mutations []SidecarMethodSpec
	for _, d := range defs {
		if d.sidecar == nil {
			continue
		}
		sc := d.sidecar
		spec := SidecarMethodSpec{
			Method:        sc.method,
			HTTPMethod:    d.httpMethod,
			Path:          muxPathToSidecarPath(d.muxPath, sc.pathIDKey),
			QueryKeys:     append([]string(nil), sc.queryKeys...),
			PathIDKey:     sc.pathIDKey,
			SendBody:      sc.sendBody,
			Timeout:       sc.timeout,
			SpecialStatus: sc.specialStatus,
			Title:         sc.title,
			Consequence:   sc.consequence,
			Risk:          sc.risk,
			ConfirmPolicy: sc.confirmPolicy,
		}
		switch sc.risk {
		case RiskLocalRead:
			reads = append(reads, spec)
		case RiskEgressRead, RiskLocalAction:
			actions = append(actions, spec)
		default:
			mutations = append(mutations, spec)
		}
	}
	// Insert composite runtime control alongside action methods in deterministic position.
	rt := runtimeControlSpec()
	actionsWithRuntime := make([]SidecarMethodSpec, 0, len(actions)+1)
	inserted := false
	for _, item := range actions {
		actionsWithRuntime = append(actionsWithRuntime, item)
		if item.Method == "mistral.channels.test" {
			actionsWithRuntime = append(actionsWithRuntime, rt)
			inserted = true
		}
	}
	if !inserted {
		actionsWithRuntime = append(actionsWithRuntime, rt)
	}
	out := make([]SidecarMethodSpec, 0, len(reads)+len(actionsWithRuntime)+len(mutations))
	out = append(out, reads...)
	out = append(out, actionsWithRuntime...)
	out = append(out, mutations...)
	return out
}

func (a *App) registerCoreHTTPRoutes(mux *http.ServeMux) {
	for _, d := range coreRouteDefinitions() {
		h := d.handler(a)
		if !d.public {
			h = a.auth(h)
		}
		pattern := d.httpMethod + " " + d.muxPath
		mux.HandleFunc(pattern, h)
	}
	for _, action := range AllowedRuntimeActions {
		var h http.HandlerFunc
		switch action {
		case "start", "stop", "restart":
			h = a.runtimeAction(action)
		case "fallback-cpu":
			h = a.fallbackCPU
		case "rollback":
			h = a.runtimeRollback
		default:
			panic(fmt.Sprintf("unhandled runtime action in contract: %q", action))
		}
		mux.HandleFunc("POST /api/v1/runtime/"+action, a.auth(h))
	}
}
