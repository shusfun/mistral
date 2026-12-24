// 开发模式假数据：覆盖渠道路由、缓存统计与客户端授权的全部关键状态。
// 只被 dev-mock/plugin.ts 引用，生产构建不会打包。
import type {
  CacheStatsResponse,
  ChannelView,
  ClientGrantItem,
  ClientPairingTicket,
  RouteHealth,
} from "../src/llm-types";
import type {
  CatalogAsset,
  DeploymentView,
  DeviceInfoResponse,
  OCRStatus,
  OperationItem,
  StatsResponse,
  StatsWindow,
} from "../src/types";

export const SCENARIOS = {
  mixed: "混合：冷却、失败、无 Key、停用、拉不到模型、多客户端在线与离线",
  allok: "全部正常",
  empty: "空：只有本地模型，缓存为空，没有客户端",
  full: "缓存接近预算上限",
  pairing: "有待审批的配对请求",
  loading: "接口延迟 6 秒返回（看骨架屏）",
  ops_running: "长任务进行中：更新/OCR/引擎/模型/部署准备",
  ops_failed: "长任务失败：更新/OCR/模型/部署失败与折叠详情",
  ops_pending_restart: "更新待重启：pending_restart 与更新说明",
  ops_uninstalled: "未装运行时与模型：首次引导与按钮禁用",
  ops_v4_repro: "V4 收尾复现：无匹配发行包、运行时/OCR 安装失败、任务无对象名",
  ops_v6_current_failed: "V6 更新已最新：历史上有失败卡片（检查更新后收起）",
  ops_v6_nonretryable: "V6 更新不可重试：需下载完整安装包",
  v7_no_source: "V7 工作台：无可用翻译来源 + 截图翻译（OCR 估算体积与下载态）",
  s2_stats: "S2 翻译统计：多客户端（T3 PowerTools、浏览器扩展、管理台工作台、API）+ 回退与失败原因",
  g2_glossary: "G2 术语表：手动预置 4 条 + 自动生效 + 待确认（含例句与把握度）+ 整理模型与定时设置",
} as const;

export type ScenarioName = keyof typeof SCENARIOS;

export interface MockState {
  scenario: ScenarioName;
  channels: (ChannelView & { _key?: string })[];
  routeOrder: string[];
  coldStartFastlane: boolean;
  cacheFallbackAny: boolean;
  health: Record<string, RouteHealth>;
  cache: CacheStatsResponse;
  grants: ClientGrantItem[];
  pairings: ClientPairingTicket[];
  /** 这些渠道拉模型列表时失败。 */
  modelFetchFails: Set<string>;
  delayMs: number;
  // V2-F1 长任务 mock 状态
  operations?: OperationItem[];
  deployments?: DeploymentView[];
  installedModels?: CatalogAsset[];
  engineInstalled?: boolean;
  backend?: "auto" | "cpu" | "cuda" | "metal";
  ocrOverride?: OCRStatus;
  updateAvailable?: { version: string; notes: string } | null;
  updateReleaseUrl?: string;
  deviceInfo?: DeviceInfoResponse;
}

const MB = 1024 * 1024;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const params = { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true };

function baseChannels(): MockState["channels"] {
  return [
    {
      id: "ch_sub2api1",
      label: "Sub2API",
      kind: "llm",
      protocol: "auto",
      base_url: "https://gateway.example.com",
      has_key: true,
      model: "claude-haiku-5-5",
      enabled: true,
      detected: { "claude-haiku-5-5": "anthropic", "gpt-5.4-mini": "openai_chat" },
      models: {
        fetched_at: iso(-3 * 3600_000),
        items: [
          {
            id: "claude-haiku-5-5",
            label: "Claude Haiku 5.5",
            status: "ok",
            tested_at: iso(-3600_000),
            adaptations: ["omit_temperature"],
          },
          { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", status: "ok", tested_at: iso(-3500_000) },
          { id: "forbidden-model", label: "Forbidden Model (502)", status: "untested" },
          { id: "quota-model", label: "Quota Exhausted Model", status: "untested" },
          { id: "param-fail-model", label: "Param Unsupported Model", status: "untested" },
          { id: "rate-limit-model", label: "Rate Limit Model (429)", status: "untested" },
          { id: "gpt-5.4-mini", status: "untested" },
          { id: "gpt-5.4", status: "untested" },
          { id: "gemini-3-flash", status: "failed", error: "http_404", tested_at: iso(-3400_000) },
          { id: "deepseek-v4", status: "untested" },
        ],
      },
      params: { ...params },
    },
    {
      id: "ch_openrtr2",
      label: "OpenRouter",
      kind: "llm",
      protocol: "openai_chat",
      base_url: "https://gateway.example.com",
      has_key: true,
      model: "google/gemini-3-flash",
      enabled: true,
      params: { ...params },
    },
    {
      id: "ch_deepl003",
      label: "DeepL Free",
      kind: "deepl",
      base_url: "https://api-free.deepl.com",
      has_key: true,
      enabled: true,
      params: { ...params },
    },
    {
      id: "ch_gemini04",
      label: "Gemini 直连",
      kind: "llm",
      protocol: "gemini",
      base_url: "https://gemini.example.com",
      has_key: false,
      model: "gemini-3-flash",
      enabled: false,
      params: { ...params },
    },
  ];
}

function baseCache(usedRatio: number): CacheStatsResponse {
  const budget = 256 * MB;
  const scopes = [
    { scope: "local:HY-MT1.5-1.8B-Q4_K_M.gguf:p1", route_id: "local", model: "HY-MT1.5-1.8B-Q4_K_M.gguf", entries: 18234, bytes: 41.2 * MB, hits: 9210, misses: 2210 },
    { scope: "cloud:ch_sub2api1:claude-haiku-5-5:p1", route_id: "ch_sub2api1", model: "claude-haiku-5-5", entries: 6120, bytes: 14.8 * MB, hits: 3021, misses: 640 },
    { scope: "cloud:ch_sub2api1:claude-sonnet-5-5:p1", route_id: "ch_sub2api1", model: "claude-sonnet-5-5", entries: 820, bytes: 2.1 * MB, hits: 0, misses: 0 },
    { scope: "cloud:ch_openrtr2:google/gemini-3-flash:p1", route_id: "ch_openrtr2", model: "google/gemini-3-flash", entries: 1302, bytes: 3.4 * MB, hits: 188, misses: 401 },
    { scope: "deepl:ch_deepl003::p1", route_id: "ch_deepl003", entries: 96, bytes: 0.2 * MB, hits: 12, misses: 31 },
    { scope: "cloud:api.example.com:gpt-4o-mini:p1", entries: 402, bytes: 1.1 * MB, hits: 0, misses: 0 },
  ];
  const natural = scopes.reduce((s, x) => s + x.bytes, 0);
  const scale = usedRatio > 0 ? (budget * usedRatio) / natural : 1;
  for (const s of scopes) {
    s.bytes = Math.round(s.bytes * scale);
    s.entries = Math.round(s.entries * scale);
  }
  return {
    budget_bytes: budget,
    used_bytes: scopes.reduce((s, x) => s + x.bytes, 0),
    scopes,
    since: iso(-5 * 3600_000 - 12 * 60_000),
  };
}

function baseGrants(): ClientGrantItem[] {
  return [
    { id: "g1", client_type: "browser_extension", client_id: "kfbnmhcpgdjoeplhinmkkdgaebmjklip", label: "Chrome · 轻译", version: "0.2.0", created_at: iso(-40 * 86400_000), connected_recent: true, last_seen_at: iso(-20_000), reported_version: "0.2.0" },
    { id: "g2", client_type: "browser_extension", client_id: "abcdefghijklmnopabcdefghijklmnop", label: "Edge · 轻译", version: "0.1.9", created_at: iso(-90 * 86400_000), connected_recent: false, last_seen_at: iso(-3 * 86400_000 - 4 * 3600_000), reported_version: "0.1.9" },
    { id: "g3", client_type: "t3_powertools", client_id: "t3pt-7f2c9a41d0e8", label: "T3 PowerTools", version: "1.4.2", created_at: iso(-2 * 86400_000), connected_recent: true, last_seen_at: iso(-8_000), reported_version: "1.4.2" },
    { id: "g4", client_type: "t3_powertools", client_id: "t3pt-b9d01c3e55aa", label: "T3 PowerTools（笔记本）", version: "1.3.0", created_at: iso(-12 * 86400_000), connected_recent: false, last_seen_at: null },
  ];
}

export function createState(scenario: ScenarioName): MockState {
  const channels = baseChannels();
  const state: MockState = {
    scenario,
    channels,
    routeOrder: ["local", ...channels.map((c) => c.id)],
    coldStartFastlane: true,
    cacheFallbackAny: true,
    health: {
      local: { state: "ok" },
      ch_sub2api1: { state: "ok" },
      ch_openrtr2: {
        state: "cooldown",
        until: iso(47_000),
        last_error: "cloud_rate_limited",
        last_error_detail: "Rate limit exceeded",
      },
      ch_deepl003: {
        state: "failed",
        last_error: "deepl_auth_rejected",
        last_error_detail: "Wrong endpoint or invalid API key",
      },
      ch_gemini04: { state: "disabled" },
    },
    cache: baseCache(0),
    grants: baseGrants(),
    pairings: [],
    modelFetchFails: new Set(["ch_openrtr2"]),
    delayMs: 0,
  };

  switch (scenario) {
    case "allok":
      for (const c of channels) {
        c.enabled = true;
        c.has_key = true;
        state.health[c.id] = { state: "ok" };
      }
      state.modelFetchFails.clear();
      break;
    case "empty":
      state.channels = [];
      state.routeOrder = ["local"];
      state.health = { local: { state: "ok" } };
      state.cache = { budget_bytes: 256 * MB, used_bytes: 0, scopes: [], since: iso(-60_000) };
      state.grants = [];
      state.engineInstalled = true;
      state.installedModels = [
        {
          id: "HY-MT1.5-1.8B-Q4_K_M.gguf",
          kind: "model",
          version: "a1b2c3d4e5f6",
          format: "gguf",
          source: "huggingface",
          repository: "tencent/HY-MT1.5-1.8B-GGUF",
          size: 1138 * MB,
          sha256: "abc123",
        },
      ];
      state.deployments = [
        {
          id: "HY-MT1.5-1.8B-Q4_K_M.gguf",
          default: true,
          model: "HY-MT1.5-1.8B-Q4_K_M.gguf",
          model_version: "a1b2c3d4e5f6",
          backend: "cuda",
          auto_start: true,
          idle_minutes: 30,
          tuning: { context: 4096, sequences: 1 },
          fingerprint: "mock-fp-default",
          status: {
            state: "running",
            backend: "cuda",
            model: "HY-MT1.5-1.8B-Q4_K_M.gguf",
            revision: "a1b2c3d4e5f6",
            updated_at: iso(-10_000),
            active: 0,
            requests: 0,
          },
        },
      ];
      break;
    case "s2_stats":
    case "g2_glossary":
      for (const c of channels) {
        c.enabled = true;
        c.has_key = true;
        state.health[c.id] = { state: "ok" };
      }
      state.engineInstalled = true;
      state.backend = "cuda";
      state.installedModels = [
        {
          id: "HY-MT1.5-1.8B-Q4_K_M.gguf",
          kind: "model",
          version: "a1b2c3d4e5f6",
          format: "gguf",
          source: "huggingface",
          repository: "tencent/HY-MT1.5-1.8B-GGUF",
          size: 1138 * MB,
          sha256: "abc123",
        },
      ];
      state.deployments = [
        {
          id: "HY-MT1.5-1.8B-Q4_K_M.gguf",
          default: true,
          model: "HY-MT1.5-1.8B-Q4_K_M.gguf",
          model_version: "a1b2c3d4e5f6",
          backend: "cuda",
          auto_start: true,
          idle_minutes: 30,
          tuning: { context: 4096, sequences: 1 },
          fingerprint: "mock-fp-default",
          status: {
            state: "running",
            backend: "cuda",
            model: "HY-MT1.5-1.8B-Q4_K_M.gguf",
            revision: "a1b2c3d4e5f6",
            updated_at: iso(-5_000),
            active: 0,
            requests: 420,
          },
        },
      ];
      break;
    case "full":
      state.cache = baseCache(0.962);
      break;
    case "pairing":
      state.pairings = [
        { request_id: "req_t3pt_01", code: "482913", client_type: "t3_powertools", client_id: "t3pt-0c1d2e3f4a5b", client_label: "T3 PowerTools", version: "1.4.2", status: "pending", created_at: iso(-4_000), expires_at: iso(116_000) },
      ];
      break;
    case "loading":
      // 足够拍到骨架屏，又不会长期占住浏览器的同主机连接。
      state.delayMs = 6_000;
      break;
    case "ops_running":
    case "ops_failed":
    case "ops_pending_restart":
    case "ops_uninstalled":
    case "ops_v4_repro":
    case "ops_v6_current_failed":
    case "ops_v6_nonretryable":
    case "v7_no_source": {
      const defModel = "HY-MT1.5-1.8B-Q4_K_M.gguf";
      state.backend = "auto";
      state.updateAvailable = {
        version: "0.2.4",
        notes:
          "- 新增更新、OCR、运行时与模型下载的就地进度与取消\n- 修复自动后端在 Windows 检测到 NVIDIA CUDA 时误选 CPU\n- 优化任务记录定位，支持折叠技术详情与精确冲突重试",
      };
      state.deviceInfo = {
        os: "windows",
        arch: "amd64",
        cpu: true,
        metal: false,
        cuda: true,
        cpu_cores: 16,
        memory: "32.0 GiB",
        memory_available: "19.4 GiB",
        memory_bytes: 32 * 1024 * MB,
        available_bytes: 19.4 * 1024 * MB,
        gpus: ["NVIDIA GeForce RTX 3070"],
        gpu_details: [
          {
            name: "NVIDIA GeForce RTX 3070",
            driver: "621.47",
            total_bytes: 8 * 1024 * MB,
            available_bytes: 6.4 * 1024 * MB,
          },
        ],
      };
      const baseDep: DeploymentView = {
        id: defModel,
        default: true,
        model: defModel,
        model_version: "a1b2c3d4e5f6",
        backend: "cuda",
        auto_start: true,
        idle_minutes: 30,
        tuning: { context: 4096, sequences: 1 },
        fingerprint: "mock-fp-default",
        status: {
          state: "stopped",
          backend: "cuda",
          model: defModel,
          revision: scenario === "ops_uninstalled" ? "" : "a1b2c3d4e5f6",
          updated_at: iso(-60_000),
          active: 0,
          requests: 12,
        },
      };
      const namedDep: DeploymentView = {
        id: "fast-slot",
        default: false,
        model: "Qwen3-4B-Q4_K_M.gguf",
        model_version: "f9e8d7c6b5a4",
        backend: "cuda",
        auto_start: false,
        idle_minutes: 15,
        tuning: { context: 8192, sequences: 2 },
        fingerprint: "mock-fp-fast",
        status: {
          state: scenario === "ops_pending_restart" ? "running" : "stopped",
          backend: "cuda",
          model: "Qwen3-4B-Q4_K_M.gguf",
          revision: "f9e8d7c6b5a4",
          updated_at: iso(-30_000),
          active: 0,
          requests: 38,
        },
      };

      if (scenario === "ops_v6_current_failed") {
        state.engineInstalled = true;
        state.updateAvailable = null;
        state.installedModels = [
          {
            id: defModel,
            kind: "model",
            version: "a1b2c3d4e5f6",
            format: "gguf",
            source: "huggingface",
            repository: "tencent/HY-MT1.5-1.8B-GGUF",
            size: 1138 * MB,
            sha256: "abc123",
          },
        ];
        state.deployments = [baseDep];
        state.operations = [
          {
            id: "op_v6_npr_fail",
            kind: "update",
            state: "failed",
            progress: 0,
            total: 0,
            step: "checking",
            error: "operation_failed",
            detail: "updater: no pending release (call Check first)",
            trace_id: "t-v6-npr",
            updated_at: iso(-20_000),
          },
          {
            id: "op_v6_already",
            kind: "update",
            state: "success",
            progress: 0,
            total: 0,
            step: "already_current",
            asset_kind: "update",
            asset_id: "0.2.4",
            trace_id: "t-v6-cur",
            updated_at: iso(-120_000),
          },
          {
            id: "op_v6_done",
            kind: "update",
            state: "success",
            progress: 100 * MB,
            total: 100 * MB,
            step: "ready",
            asset_kind: "update",
            asset_id: "0.2.4",
            trace_id: "t-v6-done",
            updated_at: iso(-300_000),
          },
        ];
      } else if (scenario === "ops_v6_nonretryable") {
        state.engineInstalled = true;
        state.updateAvailable = null;
        state.updateReleaseUrl = "https://github.com/shusfun/mistral/releases/latest";
        state.installedModels = [
          {
            id: defModel,
            kind: "model",
            version: "a1b2c3d4e5f6",
            format: "gguf",
            source: "huggingface",
            repository: "tencent/HY-MT1.5-1.8B-GGUF",
            size: 1138 * MB,
            sha256: "abc123",
          },
        ];
        state.deployments = [baseDep];
        state.operations = [
          {
            id: "op_v6_installer",
            kind: "update",
            state: "failed",
            progress: 0,
            total: 0,
            step: "checking",
            error: "update_requires_installer",
            trace_id: "t-v6-inst",
            updated_at: iso(-15_000),
          },
          {
            id: "op_v6_already_2",
            kind: "update",
            state: "success",
            progress: 0,
            total: 0,
            step: "already_current",
            asset_kind: "update",
            asset_id: "0.2.4",
            trace_id: "t-v6-cur-2",
            updated_at: iso(-180_000),
          },
        ];
      } else if (scenario === "ops_v4_repro") {
        state.engineInstalled = false;
        state.installedModels = [];
        state.deployments = [{ ...baseDep, model: "", model_version: "" }];
        state.ocrOverride = {
          installed: false,
          running: false,
          state: "missing",
          download_bytes: 148 * MB,
          disk_bytes: 0,
          engine: "RapidOCR PP-OCRv4",
          license: "Apache-2.0",
          platform_capture: true,
        };
        state.operations = [
          {
            id: "op_eng_v4_fail",
            kind: "install",
            state: "failed",
            progress: 0,
            total: 0,
            step: "checking",
            asset_kind: "engine",
            asset_id: "",
            error: "supplement_repository_required",
            trace_id: "t-eng-v4-fail",
            updated_at: iso(-10_000),
          },
          {
            id: "op_ocr_v4_fail",
            kind: "ocr_install",
            state: "failed",
            progress: 0,
            total: 0,
            step: "checking",
            source: "translate",
            error: "supplement_repository_required",
            trace_id: "t-ocr-v4-fail",
            updated_at: iso(-20_000),
          },
        ];
      } else if (scenario === "v7_no_source") {
        state.channels = [];
        state.routeOrder = ["local"];
        state.health = { local: { state: "disabled", last_error: "install_engine_and_model_first" } };
        state.engineInstalled = false;
        state.installedModels = [];
        state.deployments = [];
        state.operations = [];
        state.ocrOverride = {
          installed: true,
          running: false,
          state: "ready",
          download_bytes: 137 * MB,
          download_bytes_estimated: true,
          disk_bytes: 292 * MB,
          engine: "RapidOCR PP-OCRv4",
          license: "Apache-2.0",
          platform_capture: true,
        };
      } else if (scenario === "ops_uninstalled") {
        state.engineInstalled = false;
        state.installedModels = [];
        state.deployments = [{ ...baseDep, model: "", model_version: "" }];
        state.operations = [];
        state.ocrOverride = {
          installed: false,
          running: false,
          state: "missing",
          download_bytes: 148 * MB,
          disk_bytes: 0,
          engine: "RapidOCR PP-OCRv4",
          license: "Apache-2.0",
          platform_capture: true,
        };
      } else if (scenario === "ops_running") {
        state.engineInstalled = true;
        state.installedModels = [];
        state.deployments = [baseDep, namedDep];
        state.ocrOverride = {
          installed: false,
          running: false,
          state: "missing",
          download_bytes: 148 * MB,
          disk_bytes: 0,
          engine: "RapidOCR PP-OCRv4",
          license: "Apache-2.0",
          platform_capture: true,
        };
        state.operations = [
          {
            id: "op_upd_run",
            kind: "update",
            state: "running",
            progress: 42 * MB,
            total: 100 * MB,
            step: "downloading",
            asset_kind: "update",
            asset_id: "0.2.4",
            trace_id: "t-upd-run",
            updated_at: iso(-2_000),
          },
          {
            id: "op_ocr_run",
            kind: "ocr_install",
            state: "running",
            progress: 81 * MB,
            total: 148 * MB,
            step: "downloading",
            source: "settings",
            trace_id: "t-ocr-run",
            updated_at: iso(-3_000),
          },
          {
            id: "op_eng_run",
            kind: "install",
            state: "running",
            progress: 14 * MB,
            total: 32.6 * MB,
            step: "downloading",
            asset_kind: "engine",
            asset_id: "mistralrs-cuda-x86_64-pc-windows-msvc.zip",
            trace_id: "t-eng-run",
            updated_at: iso(-4_000),
          },
          {
            id: "op_mdl_run",
            kind: "install",
            state: "running",
            progress: 640 * MB,
            total: 1138 * MB,
            step: "downloading",
            asset_kind: "model",
            asset_id: defModel,
            repository: "tencent/HY-MT1.5-1.8B-GGUF",
            trace_id: "t-mdl-run",
            updated_at: iso(-5_000),
          },
          {
            id: "op_prep_run",
            kind: "prepare",
            state: "running",
            progress: 365 * MB,
            total: 1138 * MB,
            step: "preparing_model",
            deployment_id: defModel,
            prepare: { id: "", model: defModel, backend: "auto", start: true },
            trace_id: "t-prep-run",
            updated_at: iso(-6_000),
          },
          {
            id: "op_fb_old",
            kind: "fallback_cpu",
            state: "failed",
            progress: 0,
            total: 0,
            step: "starting",
            deployment_id: "fast-slot",
            error: "engine_start_failed",
            detail: "CUDA initialization failed: out of memory (exit code 101)",
            trace_id: "t-fb-old",
            updated_at: iso(-600_000),
          },
        ];
      } else if (scenario === "ops_failed") {
        state.engineInstalled = true;
        state.installedModels = [
          {
            id: "Qwen3-4B-Q4_K_M.gguf",
            kind: "model",
            version: "f9e8d7c6b5a4",
            format: "gguf",
            source: "huggingface",
            size: 2490 * MB,
            sha256: "deadbeef",
          },
        ];
        state.deployments = [baseDep, namedDep];
        state.ocrOverride = {
          installed: false,
          running: false,
          state: "missing",
          download_bytes: 148 * MB,
          disk_bytes: 0,
          engine: "RapidOCR PP-OCRv4",
          license: "Apache-2.0",
          platform_capture: true,
        };
        state.operations = [
          {
            id: "op_upd_fail",
            kind: "update",
            state: "failed",
            progress: 18 * MB,
            total: 100 * MB,
            step: "downloading",
            asset_kind: "update",
            asset_id: "0.2.4",
            error: "update_download_failed",
            detail: "GET https://example.com/release.zip: dial tcp timeout after 30s",
            trace_id: "t-upd-fail",
            updated_at: iso(-12_000),
          },
          {
            id: "op_ocr_fail",
            kind: "ocr_install",
            state: "failed",
            progress: 24 * MB,
            total: 148 * MB,
            step: "downloading",
            source: "settings",
            error: "download_connection_failed",
            detail: "connection reset by peer while fetching rapidocr-bundle.zip",
            trace_id: "t-ocr-fail",
            updated_at: iso(-30_000),
          },
          {
            id: "op_mdl_fail",
            kind: "install",
            state: "failed",
            progress: 310 * MB,
            total: 1138 * MB,
            step: "verifying",
            asset_kind: "model",
            asset_id: defModel,
            repository: "tencent/HY-MT1.5-1.8B-GGUF",
            error: "digest_mismatch",
            detail: "expected 8f12aa... got 0c93ff... in part chunk 4",
            trace_id: "t-mdl-fail",
            updated_at: iso(-45_000),
          },
          {
            id: "op_prep_fail",
            kind: "prepare",
            state: "failed",
            progress: 0,
            total: 0,
            step: "preparing_engine",
            deployment_id: defModel,
            prepare: { id: "", model: defModel, backend: "auto", start: true },
            error: "engine_start_failed",
            detail: "exit status 1: libcublasLt.so not found",
            trace_id: "t-prep-fail",
            updated_at: iso(-90_000),
          },
          {
            id: "op_eng_ok",
            kind: "install",
            state: "success",
            progress: 32.6 * MB,
            total: 32.6 * MB,
            step: "ready",
            asset_kind: "engine",
            asset_id: "mistralrs-cuda-x86_64-pc-windows-msvc.zip",
            trace_id: "t-eng-ok",
            updated_at: iso(-300_000),
          },
        ];
      } else {
        // ops_pending_restart
        state.engineInstalled = true;
        state.installedModels = [
          {
            id: defModel,
            kind: "model",
            version: "a1b2c3d4e5f6",
            format: "gguf",
            source: "huggingface",
            repository: "tencent/HY-MT1.5-1.8B-GGUF",
            size: 1138 * MB,
            sha256: "abc123",
          },
        ];
        state.deployments = [baseDep, namedDep];
        state.ocrOverride = {
          installed: true,
          running: true,
          state: "ready",
          download_bytes: 148 * MB,
          disk_bytes: 292 * MB,
          engine: "RapidOCR PP-OCRv4",
          license: "Apache-2.0",
          platform_capture: true,
        };
        state.operations = [
          {
            id: "op_upd_ready",
            kind: "update",
            state: "pending_restart",
            progress: 100 * MB,
            total: 100 * MB,
            step: "ready_to_restart",
            asset_kind: "update",
            asset_id: "0.2.4",
            detail: "v0.2.4",
            trace_id: "t-upd-ready",
            updated_at: iso(-5_000),
          },
          {
            id: "op_mdl_done",
            kind: "install",
            state: "success",
            progress: 1138 * MB,
            total: 1138 * MB,
            step: "ready",
            asset_kind: "model",
            asset_id: defModel,
            repository: "tencent/HY-MT1.5-1.8B-GGUF",
            trace_id: "t-mdl-done",
            updated_at: iso(-120_000),
          },
          {
            id: "op_ocr_done",
            kind: "ocr_install",
            state: "success",
            progress: 148 * MB,
            total: 148 * MB,
            step: "ready",
            source: "settings",
            trace_id: "t-ocr-done",
            updated_at: iso(-240_000),
          },
        ];
      }
      break;
    }
  }
  return state;
}

export function healthView(state: MockState): Record<string, RouteHealth> {
  const out: Record<string, RouteHealth> = {};
  const now = Date.now();
  for (const id of state.routeOrder) {
    const ch = state.channels.find((c) => c.id === id);
    if (ch && !ch.enabled) {
      out[id] = { state: "disabled" };
      continue;
    }
    const h = state.health[id] || { state: "ok" };
    if (h.state === "cooldown" && h.until && Date.parse(h.until) <= now) {
      out[id] = { state: "ok" };
    } else if (h.state === "disabled") {
      out[id] = { state: "ok" };
    } else {
      out[id] = h;
    }
  }
  return out;
}

export function buildMockStats(scenario: ScenarioName, windowKey: StatsWindow): StatsResponse {
  const now = new Date();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Local";
  const start =
    windowKey === "1h"
      ? new Date(now.getTime() - 3600_000)
      : windowKey === "24h"
        ? new Date(now.getTime() - 24 * 3600_000)
        : windowKey === "48h"
          ? new Date(now.getTime() - 48 * 3600_000)
          : new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);

  if (scenario === "empty") {
    return {
      window: windowKey,
      window_start: start.toISOString(),
      window_end: now.toISOString(),
      timezone: tz,
      total_segments: 0,
      clients: [],
    };
  }

  const mult = windowKey === "1h" ? 0.25 : windowKey === "24h" ? 1.4 : windowKey === "48h" ? 2.1 : 1;
  const s = (n: number) => Math.max(0, Math.round(n * mult));

  const t3SubOk = s(184);
  const t3SubFail = s(6);
  const t3LocalOk = s(52);
  const t3Cache = s(74);
  const t3Term = s(12);
  const t3Verb = s(9);
  const t3Fallback = s(5);

  const extSubOk = s(96);
  const extSubFail = s(2);
  const extLocalOk = s(48);
  const extCache = s(112);

  const mgrLocalOk = s(24);
  const mgrDeepLOk = s(18);
  const mgrDeepLFail = s(1);

  const apiLocalOk = s(36);

  const clients: StatsResponse["clients"] = [
    {
      client_key: "t3_powertools:desktop-workstation",
      client_type: "t3_powertools",
      client_id: "desktop-workstation",
      display_name: "T3 PowerTools",
      total_segments: t3SubOk + t3SubFail + t3LocalOk + t3Cache + t3Term + t3Verb,
      success_count: t3SubOk + t3LocalOk,
      failure_count: t3SubFail,
      cache_hits: t3Cache,
      term_kept: t3Term,
      verbatim_count: t3Verb,
      fallback_count: t3Fallback,
      chars: s(28420),
      success_rate: (t3SubOk + t3LocalOk) / Math.max(1, t3SubOk + t3LocalOk + t3SubFail),
      cache_hit_rate: t3Cache / Math.max(1, t3SubOk + t3LocalOk + t3SubFail + t3Cache),
      p50_ms: 400,
      p95_ms: 1600,
      primary_route_id: "ch_sub2api1",
      primary_route_label: "Sub2API",
      primary_model: "claude-haiku-5-5",
      errors: t3SubFail > 0 ? { cloud_rate_limited: Math.max(1, Math.round(t3SubFail * 0.67)), cloud_connection_failed: Math.max(1, t3SubFail - Math.max(1, Math.round(t3SubFail * 0.67))) } : {},
      routes: [
        {
          route_id: "ch_sub2api1",
          route_label: "Sub2API",
          model: "claude-haiku-5-5",
          total_segments: t3SubOk + t3SubFail,
          success_count: t3SubOk,
          failure_count: t3SubFail,
          cache_hits: 0,
          term_kept: 0,
          verbatim_count: 0,
          fallback_count: 0,
          chars: s(19200),
          success_rate: t3SubOk / Math.max(1, t3SubOk + t3SubFail),
          p50_ms: 400,
          p95_ms: 1600,
          errors: t3SubFail > 0 ? { cloud_rate_limited: Math.max(1, Math.round(t3SubFail * 0.67)), cloud_connection_failed: Math.max(1, t3SubFail - Math.max(1, Math.round(t3SubFail * 0.67))) } : {},
        },
        {
          route_id: "local",
          route_label: "local",
          model: "HY-MT1.5-1.8B-Q4_K_M",
          total_segments: t3LocalOk,
          success_count: t3LocalOk,
          failure_count: 0,
          cache_hits: 0,
          term_kept: 0,
          verbatim_count: 0,
          fallback_count: t3Fallback,
          chars: s(4820),
          success_rate: 1,
          p50_ms: 800,
          p95_ms: 3200,
          errors: {},
        },
        {
          route_id: "cache",
          route_label: "cache",
          model: "",
          total_segments: t3Cache,
          success_count: 0,
          failure_count: 0,
          cache_hits: t3Cache,
          term_kept: 0,
          verbatim_count: 0,
          fallback_count: 0,
          chars: s(3200),
          success_rate: null,
          p50_ms: 0,
          p95_ms: 0,
          errors: {},
        },
      ],
    },
    {
      client_key: "browser_extension:epficbaecbjclndbkkkdoliihpnbdejm",
      client_type: "browser_extension",
      client_id: "epficbaecbjclndbkkkdoliihpnbdejm",
      display_name: "轻译 Chromium (epficbae)",
      total_segments: extSubOk + extSubFail + extLocalOk + extCache,
      success_count: extSubOk + extLocalOk,
      failure_count: extSubFail,
      cache_hits: extCache,
      term_kept: 0,
      verbatim_count: 0,
      fallback_count: s(2),
      chars: s(15600),
      success_rate: (extSubOk + extLocalOk) / Math.max(1, extSubOk + extLocalOk + extSubFail),
      cache_hit_rate: extCache / Math.max(1, extSubOk + extLocalOk + extSubFail + extCache),
      p50_ms: 200,
      p95_ms: 800,
      primary_route_id: "ch_openrtr2",
      primary_route_label: "OpenRouter",
      primary_model: "google/gemini-3-flash",
      errors: extSubFail > 0 ? { cloud_rate_limited: extSubFail } : {},
      routes: [
        {
          route_id: "ch_openrtr2",
          route_label: "OpenRouter",
          model: "google/gemini-3-flash",
          total_segments: extSubOk + extSubFail,
          success_count: extSubOk,
          failure_count: extSubFail,
          cache_hits: 0,
          term_kept: 0,
          verbatim_count: 0,
          fallback_count: 0,
          chars: s(9200),
          success_rate: extSubOk / Math.max(1, extSubOk + extSubFail),
          p50_ms: 200,
          p95_ms: 800,
          errors: extSubFail > 0 ? { cloud_rate_limited: extSubFail } : {},
        },
        {
          route_id: "local",
          route_label: "local",
          model: "HY-MT1.5-1.8B-Q4_K_M",
          total_segments: extLocalOk,
          success_count: extLocalOk,
          failure_count: 0,
          cache_hits: 0,
          term_kept: 0,
          verbatim_count: 0,
          fallback_count: s(2),
          chars: s(2800),
          success_rate: 1,
          p50_ms: 400,
          p95_ms: 1600,
          errors: {},
        },
      ],
    },
    {
      client_key: "manager",
      client_type: "manager",
      client_id: "manager",
      display_name: "manager",
      total_segments: mgrLocalOk + mgrDeepLOk + mgrDeepLFail,
      success_count: mgrLocalOk + mgrDeepLOk,
      failure_count: mgrDeepLFail,
      cache_hits: 0,
      term_kept: 0,
      verbatim_count: 0,
      fallback_count: 0,
      chars: s(6120),
      success_rate: (mgrLocalOk + mgrDeepLOk) / Math.max(1, mgrLocalOk + mgrDeepLOk + mgrDeepLFail),
      cache_hit_rate: 0,
      p50_ms: 400,
      p95_ms: 1600,
      primary_route_id: "local",
      primary_route_label: "local",
      primary_model: "HY-MT1.5-1.8B-Q4_K_M",
      errors: mgrDeepLFail > 0 ? { deepl_quota_exceeded: mgrDeepLFail } : {},
      routes: [
        {
          route_id: "local",
          route_label: "local",
          model: "HY-MT1.5-1.8B-Q4_K_M",
          total_segments: mgrLocalOk,
          success_count: mgrLocalOk,
          failure_count: 0,
          cache_hits: 0,
          term_kept: 0,
          verbatim_count: 0,
          fallback_count: 0,
          chars: s(3400),
          success_rate: 1,
          p50_ms: 400,
          p95_ms: 800,
          errors: {},
        },
        {
          route_id: "ch_deepl003",
          route_label: "DeepL Free",
          model: "deepl",
          total_segments: mgrDeepLOk + mgrDeepLFail,
          success_count: mgrDeepLOk,
          failure_count: mgrDeepLFail,
          cache_hits: 0,
          term_kept: 0,
          verbatim_count: 0,
          fallback_count: 0,
          chars: s(2720),
          success_rate: mgrDeepLOk / Math.max(1, mgrDeepLOk + mgrDeepLFail),
          p50_ms: 400,
          p95_ms: 1600,
          errors: mgrDeepLFail > 0 ? { deepl_quota_exceeded: mgrDeepLFail } : {},
        },
      ],
    },
    {
      client_key: "api",
      client_type: "api",
      client_id: "api",
      display_name: "api",
      total_segments: apiLocalOk,
      success_count: apiLocalOk,
      failure_count: 0,
      cache_hits: 0,
      term_kept: 0,
      verbatim_count: 0,
      fallback_count: 0,
      chars: s(3240),
      success_rate: 1,
      cache_hit_rate: 0,
      p50_ms: 800,
      p95_ms: 1600,
      primary_route_id: "local",
      primary_route_label: "local",
      primary_model: "HY-MT1.5-1.8B-Q4_K_M",
      errors: {},
      routes: [
        {
          route_id: "local",
          route_label: "local",
          model: "HY-MT1.5-1.8B-Q4_K_M",
          total_segments: apiLocalOk,
          success_count: apiLocalOk,
          failure_count: 0,
          cache_hits: 0,
          term_kept: 0,
          verbatim_count: 0,
          fallback_count: 0,
          chars: s(3240),
          success_rate: 1,
          p50_ms: 800,
          p95_ms: 1600,
          errors: {},
        },
      ],
    },
  ];

  const totalSegments = clients.reduce((acc, c) => acc + c.total_segments, 0);
  return {
    window: windowKey,
    window_start: start.toISOString(),
    window_end: now.toISOString(),
    timezone: tz,
    total_segments: totalSegments,
    clients,
  };
}

export function channelView(ch: MockState["channels"][number]): ChannelView {
  const { _key, ...view } = ch;
  void _key;
  return view;
}
