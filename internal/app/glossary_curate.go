package app

import (
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/shusfun/mistral/internal/store"
)

const (
	curateSemaphorePriority      = 10 // strictly lower priority than translation segments (0..3)
	curateBatchSize              = 40
	curatePendingReviewBatchSize = 30
	curateManualMaxBatches       = 25
	curateMaxCallsDefault        = 20
	curateMaxCallsLimit          = 500
	curateMaxSamplesPerRun       = 600
	curateLoopInterval           = 5 * time.Minute
	curateDefaultConfMin         = 0.85
)

type CurateRunOptions struct {
	Manual        bool
	ReviewPending bool
	AuditActive   bool
}

type GlossaryCurateConfig struct {
	Enabled           bool    `json:"enabled"`
	ChannelID         string  `json:"channel_id,omitempty"`
	Model             string  `json:"model,omitempty"`
	Frequency         string  `json:"frequency"`      // "daily" | "interval" | "manual"
	IntervalHours     int     `json:"interval_hours"` // 1..168
	ScheduleMode      string  `json:"schedule_mode"`  // "idle" | "window"
	WindowStart       string  `json:"window_start"`   // "HH:MM"
	WindowEnd         string  `json:"window_end"`     // "HH:MM"
	DailyCallLimit    int     `json:"daily_call_limit"`
	DailyCallLimitSet bool    `json:"daily_call_limit_set,omitempty"`
	AutoAdoptMode     string  `json:"auto_adopt_mode"` // "auto" | "high_confidence" | "all_pending"
	ConfidenceMin     float64 `json:"confidence_min"`
}

type CurateModelOption struct {
	ChannelID    string `json:"channel_id"`
	ChannelLabel string `json:"channel_label"`
	Model        string `json:"model"`
	Label        string `json:"label"`
	IsDefault    bool   `json:"is_default,omitempty"`
}

type CurateRunResult struct {
	BatchID       string `json:"batch_id,omitempty"`
	AddedCount    int    `json:"added_count"`
	UpdatedCount  int    `json:"updated_count"`
	PendingCount  int    `json:"pending_count"`
	RejectedCount int    `json:"rejected_count,omitempty"`
	CallsUsed     int    `json:"calls_used"`
	Candidates    int    `json:"candidates"`
	SkippedReason string `json:"skipped_reason,omitempty"`
	Error         string `json:"error,omitempty"`
	ChannelID     string `json:"channel_id,omitempty"`
	ChannelLabel  string `json:"channel_label,omitempty"`
	Model         string `json:"model,omitempty"`
	AuditActive   bool   `json:"audit_active,omitempty"`
}

type curateCandidate struct {
	EN       string
	ENNorm   string
	Count    int
	Examples []string
}

var (
	curateWindowRe        = regexp.MustCompile(`^([01]\d|2[0-3]):([0-5]\d)$`)
	qyInlinePlaceholderRe = regexp.MustCompile(`__QY\d+__`)
	exSpaceBeforePunctRe  = regexp.MustCompile(`\s+([,.:;?!)\]}])`)
	exSpaceAfterOpenRe    = regexp.MustCompile(`([(\[{])\s+`)
	handleNumSuffixRe     = regexp.MustCompile(`^[a-zA-Z]{2,}[0-9]{2,}$`)
)

// commonNonGlossaryWords blocks everyday English words, time expressions, and UI fragments
// from entering the glossary automatically (manual entries are unaffected).
var commonNonGlossaryWords = map[string]bool{
	"hour": true, "hours": true, "minute": true, "minutes": true, "second": true, "seconds": true,
	"day": true, "days": true, "week": true, "weeks": true, "month": true, "months": true,
	"year": true, "years": true, "ago": true, "hide": true, "feat": true, "three": true,
	"change": true, "changes": true, "changed": true, "train": true, "token": true, "tokens": true,
	"paged": true, "target": true, "targets": true, "continuous": true, "initial": true, "binary": true,
	"writing": true, "subject": true, "sharing": true, "restart": true, "reached": true, "passive": true,
	"nothing": true, "timings": true, "told": true, "one": true, "two": true, "four": true,
	"five": true, "six": true, "seven": true, "eight": true, "nine": true, "ten": true, "zero": true,
	"first": true, "third": true, "last": true, "next": true, "prev": true, "previous": true,
	"more": true, "less": true, "show": true, "read": true, "edit": true, "save": true,
	"copy": true, "paste": true, "send": true, "open": true, "close": true, "delete": true,
	"remove": true, "create": true, "update": true, "updates": true, "submit": true, "cancel": true,
	"confirm": true, "apply": true, "reset": true, "search": true, "filter": true, "sort": true,
	"loading": true, "loaded": true, "error": true, "errors": true, "warning": true, "info": true,
	"debug": true, "success": true, "failed": true, "active": true, "inactive": true,
	"enabled": true, "disabled": true, "pending": true, "ready": true, "running": true, "stopped": true,
	"unknown": true, "default": true, "custom": true, "auto": true, "manual": true,
	"local": true, "global": true, "public": true, "private": true, "internal": true, "external": true,
	"static": true, "dynamic": true, "simple": true, "complex": true, "basic": true, "advanced": true,
	"common": true, "general": true, "special": true, "normal": true, "standard": true,
	"total": true, "count": true, "index": true, "value": true, "values": true, "key": true, "keys": true,
	"type": true, "types": true, "mode": true, "state": true, "status": true, "level": true,
	"size": true, "length": true, "width": true, "height": true, "start": true, "end": true,
	"begin": true, "finish": true, "done": true, "skip": true, "skipped": true, "keep": true, "kept": true,
	"drop": true, "dropped": true, "add": true, "added": true, "fix": true, "fixed": true,
	"docs": true, "doc": true, "chore": true, "build": true, "test": true, "tests": true,
	"merge": true, "branch": true, "tag": true, "pull": true, "push": true, "clone": true,
	"diff": true, "log": true, "logs": true, "help": true, "about": true, "home": true,
	"page": true, "pages": true, "menu": true, "panel": true, "tab": true, "tabs": true,
	"list": true, "grid": true, "card": true, "table": true, "row": true, "column": true,
	"field": true, "form": true, "input": true, "output": true, "button": true, "link": true,
	"icon": true, "image": true, "video": true, "audio": true, "file": true, "files": true,
	"folder": true, "path": true, "dir": true, "name": true, "title": true, "label": true,
	"note": true, "notes": true, "comment": true, "comments": true, "message": true, "messages": true,
	"reply": true, "post": true, "posts": true, "topic": true, "thread": true, "issue": true, "issues": true,
	"user": true, "users": true, "author": true, "member": true, "admin": true, "owner": true,
	"guest": true, "account": true, "profile": true, "setting": true, "settings": true,
	"option": true, "options": true, "config": true, "version": true, "release": true, "latest": true,
	"current": true, "main": true, "master": true, "head": true, "base": true, "root": true,
	"source": true, "result": true, "results": true, "report": true, "summary": true, "detail": true,
	"details": true, "example": true, "examples": true, "sample": true, "samples": true,
	"item": true, "items": true, "entry": true, "entries": true, "block": true, "blocks": true,
	"line": true, "lines": true, "word": true, "words": true, "text": true, "string": true,
	"number": true, "date": true, "time": true, "today": true, "yesterday": true, "tomorrow": true,
	"click": true, "press": true, "hover": true, "scroll": true, "focus": true, "blur": true,
	"drag": true, "wait": true, "sleep": true, "retry": true, "check": true, "checks": true,
	"passed": true, "found": true, "missing": true, "empty": true, "full": true, "valid": true,
	"invalid": true, "true": true, "false": true, "yes": true, "no": true, "none": true,
	"null": true, "nil": true, "ok": true, "step": true, "steps": true, "task": true, "tasks": true,
	"job": true, "jobs": true, "work": true, "works": true, "working": true, "run": true, "runs": true,
	"try": true, "tried": true, "use": true, "uses": true, "used": true, "using": true,
	"call": true, "calls": true, "called": true, "make": true, "makes": true, "made": true,
	"give": true, "gives": true, "given": true, "take": true, "takes": true, "taken": true,
	"move": true, "moved": true, "turn": true, "turned": true, "back": true, "left": true, "right": true,
	"top": true, "bottom": true, "up": true, "down": true, "near": true, "away": true,
	"big": true, "small": true, "fast": true, "slow": true, "hard": true, "easy": true,
	"bad": true, "better": true, "worse": true, "worst": true, "great": true, "nice": true, "fine": true,
	"cool": true, "sure": true, "real": true, "free": true, "paid": true, "hot": true, "cold": true,
	"warm": true, "fresh": true, "clean": true, "dirty": true, "dark": true, "light": true,
	"clear": true, "plain": true, "raw": true, "safe": true, "unsafe": true, "quick": true,
	"early": true, "late": true, "soon": true, "ever": true, "however": true, "actually": true,
	"really": true, "probably": true, "possibly": true, "usually": true, "normally": true,
	"simply": true, "directly": true, "slowly": true, "easily": true, "correctly": true,
	"properly": true, "manually": true, "automatically": true, "currently": true, "recently": true,
	"previously": true, "finally": true, "instead": true, "otherwise": true, "therefore": true,
	"anyway": true, "anything": true, "something": true, "everything": true, "anyone": true,
	"someone": true, "everyone": true, "nobody": true, "anywhere": true, "somewhere": true,
	"everywhere": true, "nowhere": true, "thanks": true, "thank": true, "sorry": true, "welcome": true,
	"bye": true,
}

var commonNoisePhrases = map[string]bool{
	"hour ago": true, "hours ago": true, "minute ago": true, "minutes ago": true,
	"second ago": true, "seconds ago": true, "day ago": true, "days ago": true,
	"week ago": true, "weeks ago": true, "month ago": true, "months ago": true,
	"year ago": true, "years ago": true, "just now": true, "read more": true,
	"learn more": true, "click here": true, "see more": true, "show more": true,
	"show less": true, "sign in": true, "sign out": true, "log in": true, "log out": true,
	"fresh bread": true, "apple tree": true, "apple trees": true, "concert hall": true,
	"post office": true, "wild flower": true, "wild flowers": true, "mountain road": true,
}

var commonLowercaseNames = map[string]bool{
	"homer": true, "wang": true, "john": true, "jane": true, "mike": true, "alex": true,
	"dave": true, "paul": true, "jack": true, "mary": true, "anna": true, "lisa": true,
	"tom": true, "bob": true, "jim": true, "dan": true, "sam": true, "ben": true,
	"joe": true, "tim": true, "leo": true, "eric": true, "ryan": true, "adam": true,
	"alan": true, "andy": true, "carl": true, "chris": true, "frank": true, "gary": true,
	"greg": true, "jeff": true, "kevin": true, "nick": true, "peter": true, "rick": true,
	"steve": true, "tony": true, "sarah": true, "emily": true, "david": true, "james": true,
	"robert": true, "michael": true, "william": true, "richard": true, "thomas": true,
	"charles": true, "daniel": true, "matthew": true, "anthony": true, "donald": true,
	"steven": true, "andrew": true, "joshua": true, "kenneth": true, "brian": true,
	"george": true, "edward": true, "ronald": true, "timothy": true, "jason": true,
	"jacob": true, "nicholas": true, "jonathan": true, "stephen": true, "larry": true,
	"justin": true, "scott": true, "brandon": true, "benjamin": true, "samuel": true,
	"gregory": true, "alexander": true, "patrick": true, "raymond": true, "dennis": true,
	"jerry": true, "tyler": true, "aaron": true, "jose": true, "henry": true, "douglas": true,
	"nathan": true, "zachary": true, "walter": true, "kyle": true, "harold": true, "keith": true,
	"roger": true, "gerald": true, "terry": true, "sean": true, "arthur": true, "austin": true,
	"noah": true, "jesse": true, "dylan": true, "bryan": true, "jordan": true, "bruce": true,
	"albert": true, "gabriel": true, "logan": true, "ralph": true, "roy": true, "vincent": true,
	"russell": true, "elijah": true, "louis": true, "philip": true, "johnny": true,
	"zhang": true, "chen": true, "zhao": true, "huang": true, "zhou": true, "yang": true,
	"zheng": true, "liang": true, "deng": true, "peng": true, "jiang": true, "shen": true,
	"tang": true, "song": true, "xiong": true, "meng": true, "feng": true, "tian": true,
	"dong": true, "xiao": true, "xie": true, "wei": true, "cai": true, "jia": true,
	"ding": true, "yao": true, "zhong": true, "yuan": true, "cui": true, "shao": true,
	"duan": true, "qian": true,
}

var lowercaseKeepOriginalTechWhitelist = map[string]bool{
	"kubernetes": true, "sqlite": true, "redis": true, "nginx": true, "ffmpeg": true,
	"docker": true, "linux": true, "github": true, "postgres": true, "postgresql": true,
	"pytorch": true, "whisper": true, "mistral": true, "mysql": true, "mongodb": true,
	"kafka": true, "rabbitmq": true, "elasticsearch": true, "grafana": true, "prometheus": true,
	"terraform": true, "ansible": true, "jenkins": true, "gitlab": true, "ubuntu": true,
	"debian": true, "fedora": true, "macos": true, "windows": true, "android": true,
	"chromium": true, "firefox": true, "webkit": true, "electron": true, "tauri": true,
	"wails": true, "react": true, "vue": true, "angular": true, "svelte": true,
	"nextjs": true, "nuxt": true, "vite": true, "webpack": true, "esbuild": true,
	"rollup": true, "babel": true, "eslint": true, "prettier": true, "typescript": true,
	"javascript": true, "golang": true, "python": true, "rust": true, "kotlin": true,
	"swift": true, "scala": true, "elixir": true, "erlang": true, "haskell": true,
	"clojure": true, "ocaml": true, "numpy": true, "pandas": true, "scipy": true,
	"tensorflow": true, "jax": true, "cuda": true, "rocm": true, "vulkan": true,
	"opengl": true, "metal": true, "webrtc": true, "webgl": true, "wasm": true,
	"grpc": true, "graphql": true, "protobuf": true, "openapi": true, "swagger": true,
	"oauth": true, "openid": true, "saml": true, "ldap": true, "kerberos": true,
	"etcd": true, "consul": true, "envoy": true, "istio": true, "helm": true,
	"kubectl": true, "podman": true, "containerd": true, "systemd": true, "bpf": true,
	"ebpf": true, "llvm": true, "clang": true, "gcc": true, "cmake": true,
	"ninja": true, "bazel": true, "cargo": true, "npm": true, "pnpm": true,
	"yarn": true, "pip": true, "conda": true, "poetry": true, "jq": true,
	"curl": true, "wget": true, "tmux": true, "neovim": true, "vim": true,
	"emacs": true, "zsh": true, "bash": true, "pwsh": true, "powershell": true,
	"openssl": true, "boringssl": true, "zlib": true, "brotli": true, "zstd": true,
	"parquet": true, "avro": true, "duckdb": true, "clickhouse": true, "tidb": true,
	"cockroachdb": true, "supabase": true, "cloudflare": true, "vercel": true, "netlify": true,
	"anthropic": true, "openai": true, "gemini": true, "claude": true, "deepseek": true,
	"llama": true, "qwen": true, "ollama": true, "vllm": true, "onnx": true,
	"triton": true, "huggingface": true, "langchain": true, "playwright": true, "puppeteer": true,
	"selenium": true, "cypress": true, "vitest": true, "jest": true, "pytest": true,
	"tailwind": true, "shadcn": true, "figma": true, "notion": true, "slack": true,
	"discord": true, "stripe": true, "sentry": true, "datadog": true, "opentelemetry": true,
	"jaeger": true, "zipkin": true, "loki": true, "minio": true, "ceph": true,
	"hdfs": true, "spark": true, "flink": true, "airflow": true, "dbt": true,
	"trino": true, "presto": true, "snowflake": true, "bigquery": true, "dynamodb": true,
	"cassandra": true, "scylladb": true, "qdrant": true, "milvus": true, "weaviate": true,
	"pinecone": true, "faiss": true, "chroma": true, "nats": true, "pulsar": true,
	"zeromq": true, "haproxy": true, "traefik": true, "caddy": true, "kong": true,
	"wireguard": true, "tailscale": true, "openvpn": true, "ipfs": true, "git": true,
	"svn": true, "btrfs": true, "zfs": true, "ntfs": true, "apfs": true,
	"posix": true, "simd": true, "avx": true, "riscv": true, "qemu": true,
	"kvm": true, "xen": true, "vmware": true, "jupyter": true, "flutter": true,
	"dart": true, "deno": true, "bun": true, "nodejs": true, "uvicorn": true,
	"gunicorn": true, "fastapi": true, "flask": true, "django": true, "rails": true,
	"laravel": true, "symfony": true, "nestjs": true, "fastify": true, "tokio": true,
	"serde": true, "reqwest": true, "prisma": true, "drizzle": true, "sqlalchemy": true,
	"hibernate": true, "mybatis": true, "flyway": true, "alembic": true, "fluentd": true,
	"logstash": true, "kibana": true, "influxdb": true, "timescaledb": true, "victoriametrics": true,
	"thanos": true, "argocd": true, "tekton": true, "buildkit": true, "kaniko": true,
	"sonarqube": true, "trivy": true, "cosign": true, "cilium": true, "calico": true,
	"coredns": true, "certbot": true, "letsencrypt": true, "markdown": true, "mdx": true,
	"latex": true, "yaml": true, "toml": true, "json": true, "jsonl": true,
	"ndjson": true, "csv": true, "tsv": true, "pdf": true, "svg": true,
	"png": true, "jpeg": true, "webp": true, "avif": true, "heic": true,
	"flac": true, "opus": true, "wav": true, "mkv": true, "webm": true,
	"rtmp": true, "rtsp": true, "ascii": true, "unicode": true, "regex": true,
	"xpath": true, "ripgrep": true, "alacritty": true, "wezterm": true, "ghostty": true,
	"vscode": true, "intellij": true, "goland": true, "pycharm": true, "webstorm": true,
	"xcode": true, "wireshark": true, "tcpdump": true, "nmap": true, "strace": true,
	"gdb": true, "lldb": true, "valgrind": true, "pprof": true, "bpftrace": true,
	"cgroup": true, "cgroups": true, "seccomp": true, "apparmor": true, "selinux": true,
	"overlayfs": true, "squashfs": true, "tmpfs": true, "virtio": true, "nvme": true,
	"pcie": true, "mqtt": true, "coap": true, "amqp": true, "quic": true,
	"http": true, "https": true, "ftp": true, "sftp": true, "rsync": true,
	"nfs": true, "iscsi": true, "rdma": true, "dpdk": true, "epoll": true,
	"kqueue": true, "iocp": true, "deepl": true, "qingyi": true, "webview": true,
	"deeplink": true, "jsonrpc": true, "geojson": true, "semver": true, "dotenv": true,
}

var techAlnumTokens = map[string]bool{
	"http2": true, "http3": true, "es6": true, "es2020": true, "es2022": true,
	"s3": true, "ec2": true, "v8": true, "k8s": true, "i18n": true, "l10n": true, "a11y": true,
	"x86": true, "arm64": true, "amd64": true, "win32": true, "win64": true,
	"int32": true, "int64": true, "uint32": true, "uint64": true, "float32": true, "float64": true,
	"utf8": true, "utf16": true, "utf32": true, "sha1": true, "sha256": true, "sha512": true,
	"md5": true, "base32": true, "base64": true, "ipv4": true, "ipv6": true,
	"tls12": true, "tls13": true, "oauth2": true, "web3": true, "webgl2": true,
	"h264": true, "h265": true, "mp3": true, "mp4": true, "av1": true, "vp9": true,
	"lz4": true, "crc32": true, "fp16": true, "fp32": true, "bf16": true,
	"int8": true, "int4": true, "ext4": true, "neo4j": true, "gpt4": true,
	"llama2": true, "llama3": true, "qwen2": true, "qwen3": true, "claude3": true, "claude4": true,
	"gemini2": true, "b2b": true, "b2c": true, "p2p": true, "w3c": true,
}

func isCommonNonGlossaryWord(lower string) bool {
	return curateStopwords[lower] || commonNonGlossaryWords[lower]
}

func isCommonLowercaseName(lower string) bool {
	return commonLowercaseNames[lower]
}

func isWhitelistedLowercaseTechTerm(lower string) bool {
	return lowercaseKeepOriginalTechWhitelist[lower]
}

func hasTechSymbolOrDigitOrUpper(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			return true
		}
		if c == '.' || c == '/' || c == '-' || c == '+' || c == '#' {
			return true
		}
	}
	return false
}

func isPureLowercaseASCII(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 'a' || s[i] > 'z' {
			return false
		}
	}
	return true
}

func isNoisyUsernameOrHandle(trimmed string) bool {
	if strings.HasPrefix(trimmed, "@") {
		return true
	}
	if strings.Contains(trimmed, "://") || strings.Contains(trimmed, "www.") || strings.Contains(trimmed, "@") {
		return true
	}
	hasLetter := false
	for _, r := range trimmed {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') {
			hasLetter = true
			break
		}
	}
	if !hasLetter {
		return true
	}
	if !strings.ContainsRune(trimmed, ' ') && handleNumSuffixRe.MatchString(trimmed) {
		if !techAlnumTokens[strings.ToLower(trimmed)] {
			return true
		}
	}
	return false
}

// isValidAutoGlossaryTerm enforces programmatic hard gates for AI-generated,
// pending-review, and active-audit glossary entries (never applied to manual entries).
func isValidAutoGlossaryTerm(en string, keepOriginal bool) bool {
	trimmed := strings.TrimSpace(en)
	if trimmed == "" || strings.ContainsAny(trimmed, "\r\n") {
		return false
	}
	runeLen := utf8.RuneCountInString(trimmed)
	if runeLen < 2 || runeLen > store.MaxGlossaryTermRunes {
		return false
	}
	if isNoisyUsernameOrHandle(trimmed) {
		return false
	}
	lower := store.NormalizeGlossaryTerm(trimmed)
	if commonNoisePhrases[lower] {
		return false
	}
	parts := strings.Fields(trimmed)
	if len(parts) == 1 {
		if isCommonNonGlossaryWord(lower) || isCommonLowercaseName(lower) {
			return false
		}
		if keepOriginal && isPureLowercaseASCII(trimmed) && !isWhitelistedLowercaseTechTerm(lower) {
			return false
		}
		return true
	}

	allCommon := true
	hasTechSignal := false
	for _, p := range parts {
		pl := strings.ToLower(p)
		if hasTechSymbolOrDigitOrUpper(p) {
			hasTechSignal = true
		}
		if isWhitelistedLowercaseTechTerm(pl) {
			hasTechSignal = true
			allCommon = false
			continue
		}
		if !isCommonNonGlossaryWord(pl) && !isCommonLowercaseName(pl) {
			allCommon = false
		}
	}
	if allCommon {
		return false
	}
	if keepOriginal && !hasTechSignal {
		return false
	}
	return true
}

func formatCurateModelSuffix(channelLabel, model string) string {
	cl := strings.TrimSpace(channelLabel)
	m := strings.TrimSpace(model)
	if cl != "" && m != "" {
		return "（" + cl + " · " + m + "）"
	}
	if m != "" {
		return "（" + m + "）"
	}
	return ""
}

func cleanGlossaryExample(raw string) string {
	s := qyInlinePlaceholderRe.ReplaceAllString(raw, " ")
	s = strings.Join(strings.Fields(s), " ")
	s = exSpaceBeforePunctRe.ReplaceAllString(s, "$1")
	s = exSpaceAfterOpenRe.ReplaceAllString(s, "$1")
	return truncateRunes(s, store.MaxGlossaryExampleRunes)
}

var curateStopwords = map[string]bool{
	"the": true, "and": true, "for": true, "with": true, "that": true, "this": true,
	"from": true, "have": true, "has": true, "had": true, "will": true, "would": true,
	"could": true, "should": true, "about": true, "into": true, "your": true, "their": true,
	"there": true, "which": true, "when": true, "where": true, "what": true, "more": true,
	"some": true, "such": true, "only": true, "also": true, "very": true, "just": true,
	"like": true, "over": true, "after": true, "before": true, "between": true, "through": true,
	"during": true, "without": true, "under": true, "again": true, "further": true, "then": true,
	"once": true, "here": true, "both": true, "each": true, "most": true, "other": true,
	"than": true, "been": true, "being": true, "were": true, "they": true, "them": true,
	"does": true, "done": true, "make": true, "made": true, "using": true, "used": true,
	"uses": true, "use": true, "can": true, "may": true, "might": true, "must": true,
	"shall": true, "not": true, "are": true, "was": true, "all": true, "any": true,
	"but": true, "out": true, "now": true, "get": true, "got": true, "let": true,
	"set": true, "its": true, "our": true, "you": true, "his": true, "her": true,
	"she": true, "him": true, "who": true, "whom": true, "whose": true, "how": true,
	"why": true, "while": true, "until": true, "since": true, "still": true, "same": true,
	"even": true, "every": true, "much": true, "many": true, "well": true, "need": true,
	"needs": true, "want": true, "wants": true, "take": true, "takes": true, "taken": true,
	"give": true, "given": true, "work": true, "works": true, "working": true, "next": true,
	"last": true, "first": true, "second": true, "new": true, "old": true, "good": true,
	"best": true, "high": true, "low": true, "long": true, "short": true, "time": true,
	"times": true, "year": true, "years": true, "days": true, "today": true,
	"another": true, "because": true, "always": true, "never": true, "often": true,
	"already": true, "whether": true, "rather": true,
	"though": true, "although": true, "either": true, "neither": true, "these": true,
	"those": true, "please": true, "hello": true, "world": true, "check": true,
	"runs": true, "cleanly": true, "daily": true, "quickly": true, "keep": true,
	// Everyday verbs, adjectives, nouns, and time expressions (ADR 0021).
	"told": true, "hide": true, "hour": true, "hours": true, "ago": true,
	"apple": true, "tree": true, "trees": true, "mountain": true, "road": true,
	"fresh": true, "bread": true, "post": true, "office": true, "wild": true,
	"flower": true, "flowers": true, "concert": true, "hall": true, "link": true,
	"said": true, "show": true, "open": true, "close": true, "back": true,
	"home": true, "page": true, "click": true, "send": true, "read": true,
	"write": true, "move": true, "call": true, "line": true, "part": true,
	"case": true, "point": true, "group": true, "number": true, "system": true,
	"change": true, "start": true, "stop": true, "help": true, "note": true,
	"list": true, "item": true, "items": true, "file": true, "files": true,
	"text": true, "word": true, "words": true, "user": true, "users": true,
	"name": true, "data": true, "info": true, "test": true, "code": true,
	"view": true, "edit": true, "save": true, "copy": true, "paste": true,
	"find": true, "look": true, "come": true, "went": true, "know": true,
	"think": true, "feel": true, "seem": true, "turn": true, "left": true,
	"right": true, "full": true, "empty": true, "true": true, "false": true,
	"yes": true, "minute": true, "minutes": true, "week": true, "weeks": true,
	"month": true, "months": true, "near": true, "down": true, "away": true,
}
