// 开发服务器的假数据层：拦截新接口（渠道、缓存统计、客户端授权），其余请求原样转给隔离的 mistral 实例。
// 只在 `vite`（serve）时由 vite.config.ts 动态加载；`vite build` 不会解析到这里。
//
// 切换场景：GET /__mock/scenario?name=<mixed|allok|empty|full|pairing|loading>
// 查看场景：GET /__mock
// 关掉整个假数据层：MISTRAL_MOCK=off npx vite
import fs from "node:fs";
import nodePath from "node:path";
import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import type { ChannelDraft, ChannelView, ResolvedProtocol } from "../src/llm-types";
import {
  SCENARIOS,
  buildMockStats,
  channelView,
  createState,
  healthView,
  type MockState,
  type ScenarioName,
} from "./fixtures";

type Req = IncomingMessage & { url?: string };

const FORWARD_HEADERS = ["cookie", "authorization", "x-mistral-ui", "traceparent", "content-type", "accept"];

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function fail(res: ServerResponse, status: number, code: string, detail?: string) {
  send(res, status, { error: { code, detail } });
}

async function readBody(req: Req): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function parseJSON<T>(buf: Buffer): T | null {
  if (!buf.length) return {} as T;
  try {
    return JSON.parse(buf.toString("utf8")) as T;
  } catch {
    return null;
  }
}

function upstreamHeaders(req: Req): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARD_HEADERS) {
    const v = req.headers[name];
    if (typeof v === "string") out[name] = v;
  }
  return out;
}

async function forwardJSON(backend: string, req: Req, body?: Buffer) {
  const resp = await fetch(backend + req.url, {
    method: req.method,
    headers: upstreamHeaders(req),
    body: body && body.length ? body : undefined,
  });
  const text = await resp.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { resp, text, json };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function guessProtocol(model: string): ResolvedProtocol {
  if (model.startsWith("claude")) return "anthropic";
  if (model.startsWith("gemini") || model.includes("/gemini")) return "gemini";
  return "openai_chat";
}

function randomId() {
  return "ch_" + Math.random().toString(36).slice(2, 10).padEnd(8, "0");
}

export function devMockPlugin({ backend }: { backend: string }): Plugin {
  let state: MockState = createState("mixed");
  const streamFailedOnce = new Set<string>();
  let mockOcrMode: "real" | "installed" | "missing" | "fail_all" | "partial_fail" | "confirm" | "no_source" = "real";
  let mockOcrSampleId: string | null = null;
  let mockOcrDownloadBytes = 0;
  let mockOcrDownloadEstimated = true;
  let mockPlatformCapture = false;
  let mockOcrInstallFail = false;
  let mockOperations: any[] = [];
  let mockOcrTimer: ReturnType<typeof setInterval> | null = null;
  const mockSseClients = new Set<ServerResponse>();
  let mockOcrCalls: { confirm_cloud_image?: boolean; routing?: string; sample?: string }[] = [];
  const closeMockSse = () => {
    for (const client of mockSseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    mockSseClients.clear();
  };

  const emitMockSseStatus = () => {
    const payload = JSON.stringify(offlineFallbackStatus());
    for (const client of [...mockSseClients]) {
      if (client.writableEnded || client.destroyed) {
        mockSseClients.delete(client);
        continue;
      }
      try {
        client.write(`event: status\ndata: ${payload}\n\n`);
      } catch {
        mockSseClients.delete(client);
      }
    }
  };

  const stopMockOcrInstall = () => {
    if (mockOcrTimer) {
      clearInterval(mockOcrTimer);
      mockOcrTimer = null;
    }
  };

  const samplesDir = nodePath.resolve(import.meta.dirname, "ocr-samples");
  type MockOcrSample = {
    id: string;
    title: string;
    file: string;
    sha256: string;
    width: number;
    height: number;
    target_lang: string;
    detected_source_lang: string;
    segments: {
      source: string;
      raw_source: string;
      box: [number, number, number, number];
      lines: {
        box: [number, number, number, number];
        quad?: [[number, number], [number, number], [number, number], [number, number]];
        angle?: number;
      }[];
      translation: string;
      channel: string;
    }[];
  };
  let cachedSamples: MockOcrSample[] | null = null;
  const loadOcrSamples = (): MockOcrSample[] => {
    if (cachedSamples) return cachedSamples;
    try {
      const raw = fs.readFileSync(nodePath.join(samplesDir, "manifest.json"), "utf8");
      const parsed = JSON.parse(raw);
      cachedSamples = Array.isArray(parsed) ? parsed : [];
    } catch {
      cachedSamples = [];
    }
    return cachedSamples;
  };
  const decodeImageSha256 = (input: string): string | null => {
    try {
      const b64 = input.includes(",") ? input.split(",")[1] : input;
      const buf = Buffer.from(b64, "base64");
      return crypto.createHash("sha256").update(buf).digest("hex");
    } catch {
      return null;
    }
  };
  // 离线时保存过的设置（主题、语言等）覆盖在默认值上，刷新后仍生效。
  const offlineSettings: Record<string, unknown> = {};
  const mockGlossaryNow = Date.now();
  let mockGlossaryNextId = 10;
  let mockGlossaryEntries = [
    { id: 1, en: "contract", en_norm: "contract", target_lang: "zh-CN", translation: "契约", keep_original: false, source: "manual", status: "active", confidence: 1, examples: [] as string[], created_at: mockGlossaryNow - 86400000, updated_at: mockGlossaryNow - 86400000 },
    { id: 2, en: "lane", en_norm: "lane", target_lang: "zh-CN", translation: "泳道", keep_original: false, source: "manual", status: "active", confidence: 1, examples: [] as string[], created_at: mockGlossaryNow - 86400000, updated_at: mockGlossaryNow - 86400000 },
    { id: 3, en: "envelope", en_norm: "envelope", target_lang: "zh-CN", translation: "包络", keep_original: false, source: "manual", status: "active", confidence: 1, examples: [] as string[], created_at: mockGlossaryNow - 86400000, updated_at: mockGlossaryNow - 86400000 },
    { id: 4, en: "runner", en_norm: "runner", target_lang: "zh-CN", translation: "运行器", keep_original: false, source: "manual", status: "active", confidence: 1, examples: [] as string[], created_at: mockGlossaryNow - 86400000, updated_at: mockGlossaryNow - 86400000 },
    { id: 5, en: "pipeline", en_norm: "pipeline", target_lang: "zh-CN", translation: "流水线", keep_original: false, source: "auto", status: "active", confidence: 0.94, examples: ["The pipeline runs checks after push."], created_at: mockGlossaryNow - 3600000, updated_at: mockGlossaryNow - 3600000 },
    { id: 6, en: "Qingyi", en_norm: "qingyi", target_lang: "zh-CN", translation: "", keep_original: true, source: "manual", status: "active", confidence: 1, examples: [] as string[], created_at: mockGlossaryNow - 7200000, updated_at: mockGlossaryNow - 7200000 },
    { id: 7, en: "scheduler", en_norm: "scheduler", target_lang: "zh-CN", translation: "调度器", keep_original: false, source: "auto", status: "pending", confidence: 0.72, examples: ["The scheduler triggers nightly curation.", "Configure the scheduler window in settings."], created_at: mockGlossaryNow - 1800000, updated_at: mockGlossaryNow - 1800000 },
    { id: 8, en: "worktree", en_norm: "worktree", target_lang: "zh-CN", translation: "工作树", keep_original: false, source: "seed", status: "pending", confidence: 0.85, examples: ["Run each task inside an isolated git worktree."], created_at: mockGlossaryNow - 1200000, updated_at: mockGlossaryNow - 1200000 },
  ];
  let mockCurateConfig = {
    enabled: true,
    channel_id: "",
    model: "",
    frequency: "daily",
    interval_hours: 24,
    schedule_mode: "idle",
    window_start: "02:00",
    window_end: "06:00",
    daily_call_limit: 20,
    auto_adopt_mode: "high_confidence",
    confidence_min: 0.85,
  };
  let mockGlossaryBatches = [
    {
      id: "gb_mock_1",
      operation_id: "op_cur_mock_1",
      target_lang: "zh-CN",
      added_count: 1,
      updated_count: 0,
      pending_count: 1,
      rejected_count: 0,
      calls_used: 1,
      status: "done",
      created_at: mockGlossaryNow - 1800000,
    },
  ];
  const mockGlossaryCounts = () => {
    const live = mockGlossaryEntries.filter((e) => e.status !== "rejected");
    return {
      total: live.length,
      active: live.filter((e) => e.status === "active").length,
      pending: live.filter((e) => e.status === "pending").length,
      manual: live.filter((e) => e.source === "manual").length,
      auto: live.filter((e) => e.source === "auto").length,
      seed: live.filter((e) => e.source === "seed").length,
      keep_original: live.filter((e) => e.keep_original).length,
    };
  };
  const isOpsScenario = () =>
    state.scenario.startsWith("ops_") ||
    state.scenario === "v7_no_source" ||
    state.scenario === "s2_stats" ||
    state.scenario === "g2_glossary" ||
    state.scenario === "empty";
  const mockEngineAsset = (backendReq: string) => {
    const resolved =
      backendReq === "auto" ? "cuda" : backendReq || "cpu";
    const pkg =
      resolved === "cuda"
        ? "mistralrs-cuda-x86_64-pc-windows-msvc.zip"
        : "mistralrs-cpu-x86_64-pc-windows-msvc.zip";
    return {
      engine: {
        id: pkg,
        kind: "engine",
        version: "v0.9.5",
        backend: resolved,
        source: "supplement",
        size: resolved === "cuda" ? 48 * 1024 * 1024 : 32.6 * 1024 * 1024,
        sha256: "mock-sha256",
      },
      backend_requested: backendReq || "auto",
      backend_resolved: resolved,
      backend_reason: backendReq === "auto" || !backendReq ? "cuda_detected" : "explicit",
      backend_gpu: backendReq === "auto" || !backendReq ? "NVIDIA GeForce RTX 3070" : "",
    };
  };
  const mockCatalogModels = [
    {
      id: "HY-MT1.5-1.8B-Q4_K_M.gguf",
      kind: "model",
      version: "a1b2c3d4e5f6",
      format: "gguf",
      source: "huggingface",
      repository: "tencent/HY-MT1.5-1.8B-GGUF",
      size: 1138 * 1024 * 1024,
      sha256: "mock-hy-mt",
      recommended: true,
    },
    {
      id: "Qwen3-4B-Q4_K_M.gguf",
      kind: "model",
      version: "f9e8d7c6b5a4",
      format: "gguf",
      source: "huggingface",
      repository: "tencent/HY-MT1.5-1.8B-GGUF",
      size: 2490 * 1024 * 1024,
      sha256: "mock-qwen3-4b",
    },
    {
      id: "Qwen3-8B-Q4_K_M.gguf",
      kind: "model",
      version: "123456789abc",
      format: "gguf",
      source: "huggingface",
      repository: "tencent/HY-MT1.5-1.8B-GGUF",
      size: 5020 * 1024 * 1024,
      sha256: "mock-qwen3-8b",
    },
  ];
  const offlineFallbackStatus = () => {
    const installed = state.installedModels || [];
    const hasEng = isOpsScenario() ? Boolean(state.engineInstalled) : true;
    const hasModel = isOpsScenario() ? installed.length > 0 : true;
    const selectedBackend = state.backend === "auto" || !state.backend ? "cuda" : state.backend;
    return {
      status: {
        state: "stopped",
        backend: selectedBackend,
        model: hasModel ? installed[0]?.id || "HY-MT1.5-1.8B-Q4_K_M.gguf" : "",
        revision: hasModel ? installed[0]?.version || "mock" : "",
        updated_at: new Date().toISOString(),
        active: 0,
        requests: 0,
      },
      settings: {
        theme: "light",
        language: "zh-CN",
        backend: state.backend || "auto",
        model: hasModel ? installed[0]?.id || "HY-MT1.5-1.8B-Q4_K_M.gguf" : "",
        model_version: hasModel ? installed[0]?.version || "" : "",
        auto_start: true,
        idle_minutes: 30,
        engine: hasEng ? "mistralrs-cuda" : "",
        engine_version: hasEng ? "v0.9.5" : "",
        default_target_lang: "zh-CN",
        cloud_image_confirmed: true,
        cache_budget_bytes: 256 * 1024 * 1024,
        cache_fallback_any: state.cacheFallbackAny,
        ...offlineSettings,
      },
      recovered_from_backup: false,
      temp_storage: { files: 0, bytes: 0 },
      // 长任务场景（F1）用 state.ocrOverride；工作台场景（F2）用 mockOcrMode 等变量。
      ocr: state.ocrOverride || {
        installed: mockOcrMode === "installed" ||
          mockOcrMode === "fail_all" ||
          mockOcrMode === "partial_fail" ||
          mockOcrMode === "confirm" ||
          mockOcrMode === "no_source",
        running: false,
        state: mockOcrMode === "installed" ||
          mockOcrMode === "fail_all" ||
          mockOcrMode === "partial_fail" ||
          mockOcrMode === "confirm" ||
          mockOcrMode === "no_source" ? "ready" : "missing",
        download_bytes: mockOcrDownloadBytes,
        download_bytes_estimated: mockOcrDownloadEstimated,
        disk_bytes: mockOcrMode === "missing" ? 0 : 148 * 1024 * 1024,
        engine: "RapidOCR PP-OCRv4",
        license: "Apache-2.0",
        platform_capture: mockPlatformCapture,
      },
      operations: [...(state.operations || []), ...mockOperations],
      platform: "windows/amd64",
      version: state.scenario.startsWith("ops_v6_") ? "v0.2.4" : "0.2.3",
      instance: "mock-inst-1",
      ...(state.updateReleaseUrl ? { update_release_url: state.updateReleaseUrl } : {}),
      model_revision: hasModel ? installed[0]?.version || "mock" : "",
      deployment_revision: "mock",
      deployments: state.deployments || [],
      endpoint: "http://127.0.0.1:19852",
      selected_backend: selectedBackend,
      ...overrides(),
      extension: extensionOverride({}),
    };
  };

  const mockLimits = {
    max_segments: 256,
    max_segment_chars: 8000,
    max_total_chars: 64000,
  };

  const countCodePoints = (text: string) => {
    let n = 0;
    for (const _ of text) n++;
    return n;
  };

  const detectMockLang = (text: string): string | undefined => {
    if (/[\u3040-\u30ff]/.test(text)) return "ja";
    if (/[\uac00-\ud7af]/.test(text)) return "ko";
    if (/[\u4e00-\u9fff]/.test(text)) return "zh-CN";
    if (/[A-Za-z]/.test(text)) return "en";
    return undefined;
  };

  const mockTranslateText = (source: string, targetLang: string): string => {
    const clean = source.replace(/\[(CACHE|DICT|FAIL|COLD)\]\s*/g, "").trim();
    if (!clean) return source;
    if (targetLang.toLowerCase().startsWith("en")) {
      return `[EN] ${clean}`;
    }
    const dict: Record<string, string> = {
      "Hello world": "你好，世界",
      "Good morning": "早上好",
      "Cached paragraph": "这是一段命中缓存的译文。",
    };
    if (dict[clean]) return dict[clean];
    if (/^[\u4e00-\u9fff]/.test(clean)) return `（译至 ${targetLang}）${clean}`;
    return `译文：${clean}`;
  };

  const c3HealthView = () => {
    // 按 C3 契约归一化健康视图：冷却到期转 half_open，无 Key 云端渠道标 failed + cloud_key_required，
    // 渠道不在 route_order 或停用标 disabled。
    const raw = healthView(state);
    const now = Date.now();
    const health: Record<string, any> = { ...raw };
    for (const ch of state.channels) {
      if (!ch.enabled || !state.routeOrder.includes(ch.id)) {
        health[ch.id] = { state: "disabled" };
        continue;
      }
      if (!ch.has_key) {
        health[ch.id] = {
          state: "failed",
          last_error: ch.kind === "deepl" ? "deepl_key_required" : "cloud_key_required",
        };
        continue;
      }
      const prev = state.health[ch.id];
      if (prev?.state === "cooldown" && prev.until && Date.parse(prev.until) <= now) {
        health[ch.id] = {
          state: "half_open",
          last_error: "cloud_rate_limited",
          last_error_detail: prev.last_error_detail || "429 Too Many Requests",
        };
      } else if (prev?.state === "cooldown" && prev.until) {
        health[ch.id] = {
          state: "cooldown",
          until: prev.until,
          last_error: "cloud_rate_limited",
          last_error_detail: prev.last_error_detail || "429 Too Many Requests",
        };
      } else if (prev?.state === "failed") {
        health[ch.id] = {
          state: "failed",
          last_error: ch.kind === "deepl" ? "deepl_auth_rejected" : "cloud_auth_rejected",
          last_error_detail: prev.last_error_detail || "HTTP 403 Invalid API key",
        };
      } else if (prev?.state === "half_open") {
        health[ch.id] = {
          state: "half_open",
          last_error: prev.last_error || "cloud_rate_limited",
          last_error_detail: prev.last_error_detail,
        };
      }
    }
    return health;
  };

  const overrides = () => ({
    channels: state.channels.map(channelView),
    route_order: [...state.routeOrder],
    cold_start_fastlane: state.coldStartFastlane,
    cache_fallback_any: state.cacheFallbackAny,
    route_health: c3HealthView(),
    ...(state.operations ? { operations: [...state.operations, ...mockOperations] } : {}),
    ...(state.deployments ? { deployments: state.deployments } : {}),
    ...(state.ocrOverride ? { ocr: state.ocrOverride } : {}),
  });

  const extensionOverride = (real: any) => ({
    ...(real || {}),
    paired: state.grants.length > 0,
    connected_recent: state.grants.some((g) => g.connected_recent),
    grants: state.grants,
    pending_pairings: state.pairings,
  });

  const listView = () => ({
    channels: state.channels.map(channelView),
    route_order: [...state.routeOrder],
    cold_start_fastlane: state.coldStartFastlane,
    cache_fallback_any: state.cacheFallbackAny,
    health: c3HealthView(),
  });

  async function handle(req: Req, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url || "/", "http://mock.local");
    const path = url.pathname;
    const method = req.method || "GET";

    if (path === "/__mock") {
      send(res, 200, { current: state.scenario, scenarios: SCENARIOS });
      return true;
    }
    if (path === "/__mock/scenario") {
      const name = url.searchParams.get("name") as string | null;
      if (name === "halfopen") {
        state = createState("mixed");
        state.health.ch_openrtr2 = {
          state: "half_open",
          last_error: "cloud_rate_limited",
          last_error_detail: "429 Too Many Requests (cooldown elapsed)",
        };
        send(res, 200, { ok: true, current: "halfopen" });
        return true;
      }
      if (!name || !(name in SCENARIOS)) {
        fail(res, 400, "unknown_scenario");
        return true;
      }
      state = createState(name as ScenarioName);
      stopMockOcrInstall();
      mockOperations = [];
      if (name === "v7_no_source") {
        mockOcrMode = "no_source";
        mockOcrDownloadBytes = 137 * 1024 * 1024;
        mockOcrDownloadEstimated = true;
        mockPlatformCapture = true;
      }
      closeMockSse();
      send(res, 200, { ok: true, current: name });
      return true;
    }

    if (path === "/__mock/ocr") {
      const installed = url.searchParams.get("installed");
      const modeParam = url.searchParams.get("mode");
      if (url.searchParams.get("reset") === "1") {
        stopMockOcrInstall();
        mockOperations = [];
        mockOcrInstallFail = false;
        mockOcrCalls = [];
      }
      if (modeParam && ["real", "installed", "missing", "fail_all", "partial_fail", "confirm", "no_source"].includes(modeParam)) {
        mockOcrMode = modeParam as typeof mockOcrMode;
        mockOcrCalls = [];
      } else if (installed === "1") {
        mockOcrMode = "installed";
        mockOcrCalls = [];
      } else if (installed === "0") {
        mockOcrMode = "missing";
        mockOcrCalls = [];
      } else if (installed === "real") {
        mockOcrMode = "real";
        mockOcrCalls = [];
      }
      if (url.searchParams.has("bytes")) {
        const b = Number(url.searchParams.get("bytes"));
        mockOcrDownloadBytes = Number.isFinite(b) && b >= 0 ? Math.floor(b) : 0;
      }
      if (url.searchParams.has("estimated")) {
        mockOcrDownloadEstimated = url.searchParams.get("estimated") !== "0";
      }
      if (state.ocrOverride && (modeParam || installed !== null || url.searchParams.has("bytes") || url.searchParams.has("estimated"))) {
        const isInst =
          mockOcrMode === "installed" ||
          mockOcrMode === "fail_all" ||
          mockOcrMode === "partial_fail" ||
          mockOcrMode === "confirm" ||
          mockOcrMode === "no_source";
        state.ocrOverride = {
          ...state.ocrOverride,
          installed: isInst,
          state: isInst ? "ready" : "missing",
          download_bytes: mockOcrDownloadBytes || state.ocrOverride.download_bytes,
          download_bytes_estimated: mockOcrDownloadEstimated,
          disk_bytes: isInst ? state.ocrOverride.disk_bytes || 292 * 1024 * 1024 : 0,
        };
      }
      if (url.searchParams.has("downloading") && url.searchParams.get("downloading") === "1") {
        stopMockOcrInstall();
        const total = Math.round(137.06 * 1024 * 1024);
        mockOperations = [
          {
            id: "op_ocr_mock_dl",
            kind: "ocr_install",
            state: "running",
            progress: Math.round(34.91 * 1024 * 1024),
            total,
            step: "downloading",
            source: "translate",
            asset_kind: "ocr",
            asset_id: "rapidocr-ppocrv4",
            trace_id: "mock-ocr-dl",
            updated_at: new Date().toISOString(),
          },
        ];
        if (state.ocrOverride) {
          state.ocrOverride = { ...state.ocrOverride, installed: false, state: "missing", disk_bytes: 0 };
        }
      }
      if (url.searchParams.has("platform_capture")) {
        mockPlatformCapture = url.searchParams.get("platform_capture") === "1";
      }
      if (url.searchParams.has("fail_install")) {
        mockOcrInstallFail = url.searchParams.get("fail_install") === "1";
      }
      if (url.searchParams.has("sample")) {
        const s = url.searchParams.get("sample");
        mockOcrSampleId = s ? s : null;
      }
      emitMockSseStatus();
      send(res, 200, {
        mode: mockOcrMode,
        sample: mockOcrSampleId,
        bytes: mockOcrDownloadBytes,
        platform_capture: mockPlatformCapture,
        fail_install: mockOcrInstallFail,
        calls: mockOcrCalls,
        operations: mockOperations,
      });
      return true;
    }

    if (path === "/api/v1/ocr/install" && method === "POST") {
      const body = parseJSON<{ source?: string }>(await readBody(req));
      if (mockOperations.some((op) => op.state === "running")) {
        const active = mockOperations.find((op) => op.state === "running");
        send(res, 409, {
          error: {
            code: "installation_in_progress",
            conflict_kind: active.kind,
            conflict_id: active.id,
          },
        });
        return true;
      }
      const total = mockOcrDownloadBytes > 0 ? mockOcrDownloadBytes : 96 * 1024 * 1024;
      const op = {
        id: "op_ocr_mock_" + Date.now(),
        kind: "ocr_install",
        state: "running",
        progress: Math.round(total * 0.15),
        total,
        step: "downloading",
        source: body?.source || "translate",
        asset_kind: "ocr",
        asset_id: "rapidocr",
        trace_id: "mock-ocr-install",
        updated_at: new Date().toISOString(),
      };
      mockOperations = [op];
      emitMockSseStatus();
      stopMockOcrInstall();
      let tick = 0;
      mockOcrTimer = setInterval(() => {
        tick++;
        if (tick === 1) {
          op.progress = Math.round(total * 0.52);
          op.step = "downloading";
          op.updated_at = new Date().toISOString();
          emitMockSseStatus();
        } else if (tick === 2 && mockOcrInstallFail) {
          stopMockOcrInstall();
          op.state = "failed";
          (op as any).error = "cloud_connection_failed";
          op.updated_at = new Date().toISOString();
          emitMockSseStatus();
        } else if (tick === 2) {
          op.progress = total;
          op.step = "verifying";
          op.updated_at = new Date().toISOString();
          emitMockSseStatus();
        } else {
          stopMockOcrInstall();
          op.progress = total;
          op.step = "ready";
          op.state = "success";
          op.updated_at = new Date().toISOString();
          mockOcrMode = "installed";
          emitMockSseStatus();
        }
      }, 650);
      send(res, 200, { ok: true, operation: op });
      return true;
    }

    if (path === "/api/v1/tasks/cancel" && method === "POST") {
      const body = parseJSON<{ id?: string }>(await readBody(req));
      const target = mockOperations.find((op) => op.id === body?.id && op.state === "running");
      if (target) {
        stopMockOcrInstall();
        target.state = "cancelled";
        target.updated_at = new Date().toISOString();
        emitMockSseStatus();
        send(res, 200, { ok: true });
        return true;
      }
      const upstream = await forwardJSON(backend, req).catch(() => null);
      if (upstream) {
        res.statusCode = upstream.resp.status;
        res.setHeader("Content-Type", "application/json");
        res.end(upstream.text);
        return true;
      }
      send(res, 404, { error: { code: "operation_not_found" } });
      return true;
    }

    if (path === "/__mock/ocr-samples" && method === "GET") {
      send(res, 200, { samples: loadOcrSamples() });
      return true;
    }

    if (path.startsWith("/__mock/ocr-samples/") && method === "GET") {
      const name = nodePath.basename(path.slice("/__mock/ocr-samples/".length));
      if (!/^[a-zA-Z0-9._-]+\.png$/.test(name)) {
        fail(res, 400, "invalid_sample_name");
        return true;
      }
      const filePath = nodePath.join(samplesDir, name);
      if (!fs.existsSync(filePath)) {
        fail(res, 404, "sample_not_found");
        return true;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "no-store");
      res.end(fs.readFileSync(filePath));
      return true;
    }

    if (path === "/api/v1/capabilities" && method === "GET") {
      const upstream = await forwardJSON(backend, req).catch(() => null);
      if (upstream?.resp.ok && upstream.json) {
        send(res, 200, { ...upstream.json, limits: mockLimits });
      } else {
        send(res, 200, { engine: "mock", features: {}, limits: mockLimits });
      }
      return true;
    }

    if (path === "/api/v1/devices" && method === "GET" && isOpsScenario() && state.deviceInfo) {
      send(res, 200, state.deviceInfo);
      return true;
    }

    if (path === "/api/v1/catalog" && method === "GET" && isOpsScenario()) {
      send(res, 200, {
        repositories: [
          { id: "tencent/HY-MT1.5-1.8B-GGUF", description: "推荐翻译模型（GGUF）", format: "gguf" },
          { id: "Qwen/Qwen3-4B-GGUF", description: "多语言通用大模型", format: "gguf" },
        ],
      });
      return true;
    }

    if (path === "/api/v1/assets" && method === "GET" && isOpsScenario()) {
      const backendArg = url.searchParams.get("backend") || state.backend || "auto";
      if (state.scenario === "ops_v4_repro") {
        send(res, 200, {
          engine: { id: "", kind: "engine", version: "", size: 0, source: "" },
          backend_requested: backendArg,
          backend_resolved: "cuda",
          backend_reason: "cuda_detected",
          backend_gpu: "NVIDIA GeForce RTX 3070",
          models: mockCatalogModels,
          errors: { engine: "supplement_repository_required" },
        });
        return true;
      }
      send(res, 200, {
        ...mockEngineAsset(backendArg),
        models: mockCatalogModels,
        errors: {},
      });
      return true;
    }

    if (path === "/api/v1/models" && method === "GET" && isOpsScenario()) {
      send(res, 200, { models: state.installedModels || [] });
      return true;
    }

    if (path === "/api/v1/storage/legacy" && method === "GET" && isOpsScenario()) {
      send(res, 200, { exists: false, path: "", bytes: 0 });
      return true;
    }

    if (path === "/api/v1/update/check" && method === "POST" && isOpsScenario()) {
      const currentVer = state.scenario.startsWith("ops_v6_") ? "v0.2.4" : "0.2.3";
      const upd = state.updateAvailable;
      if (upd) {
        send(res, 200, {
          current: currentVer,
          available: true,
          notes: upd.notes,
          manifest: { version: upd.version, notes: upd.notes },
        });
      } else {
        send(res, 200, { current: currentVer, available: false, notes: "" });
      }
      return true;
    }

    if (path === "/api/v1/update/install" && method === "POST" && isOpsScenario()) {
      const ops = (state.operations ||= []);
      const op = {
        id: `op_upd_${Date.now()}`,
        kind: "update",
        state: "running" as const,
        progress: 12 * 1024 * 1024,
        total: 100 * 1024 * 1024,
        step: "downloading",
        asset_kind: "update",
        asset_id: state.updateAvailable?.version || "0.2.4",
        trace_id: `t-${Date.now()}`,
        updated_at: new Date().toISOString(),
      };
      ops.unshift(op);
      send(res, 202, op);
      return true;
    }

    if (path === "/api/v1/update/restart" && method === "POST" && isOpsScenario()) {
      send(res, 202, { ok: true });
      return true;
    }

    if (path === "/api/v1/ocr/install" && method === "POST" && isOpsScenario()) {
      const body = parseJSON<{ source?: string }>(await readBody(req));
      const ops = (state.operations ||= []);
      const op = {
        id: `op_ocr_${Date.now()}`,
        kind: "ocr_install",
        state: "running" as const,
        progress: 16 * 1024 * 1024,
        total: 148 * 1024 * 1024,
        step: "downloading",
        source: body?.source || "",
        trace_id: `t-${Date.now()}`,
        updated_at: new Date().toISOString(),
      };
      ops.unshift(op);
      send(res, 202, op);
      return true;
    }

    if (path === "/api/v1/assets/install" && method === "POST" && isOpsScenario()) {
      const body = parseJSON<{ kind?: string; id?: string; repository?: string }>(await readBody(req));
      const ops = (state.operations ||= []);
      const op = {
        id: `op_inst_${Date.now()}`,
        kind: "install",
        state: "running" as const,
        progress: 8 * 1024 * 1024,
        total: 1138 * 1024 * 1024,
        step: "downloading",
        asset_kind: body?.kind || "model",
        asset_id: body?.id || "",
        repository: body?.repository || "",
        trace_id: `t-${Date.now()}`,
        updated_at: new Date().toISOString(),
      };
      ops.unshift(op);
      send(res, 202, op);
      return true;
    }

    if (path === "/api/v1/tasks/cancel" && method === "POST" && isOpsScenario()) {
      const body = parseJSON<{ id?: string }>(await readBody(req));
      const op = (state.operations || []).find((o) => o.id === body?.id);
      if (op && op.state === "running") {
        op.state = "cancelled";
        op.updated_at = new Date().toISOString();
      }
      send(res, 200, { ok: true });
      return true;
    }

    if (path === "/api/v1/translate/stream" && method === "POST") {
      if (state.scenario === "v7_no_source") {
        await readBody(req);
        fail(res, 503, "install_engine_and_model_first");
        return true;
      }
      const body = parseJSON<{
        segments?: { index?: number; source?: string; priority?: number }[];
        target_lang?: string;
        routing?: string;
        stream_id?: string;
      }>(await readBody(req));
      if (!body) return fail(res, 400, "invalid_json"), true;
      const segs = body.segments;
      if (!Array.isArray(segs) || segs.length === 0) {
        return fail(res, 400, "translation_input_empty"), true;
      }
      if (body.stream_id && !/^[a-zA-Z0-9-]{1,64}$/.test(body.stream_id)) {
        return fail(res, 400, "invalid_stream_id"), true;
      }
      if (segs.length > mockLimits.max_segments) {
        return fail(res, 400, "translation_too_many_segments"), true;
      }
      const seenIndices = new Set<number>();
      let totalChars = 0;
      for (const seg of segs) {
        if (typeof seg?.index !== "number" || !Number.isInteger(seg.index) || seg.index < 0 || seenIndices.has(seg.index)) {
          return fail(res, 400, "invalid_params"), true;
        }
        seenIndices.add(seg.index);
        const src = typeof seg.source === "string" ? seg.source : "";
        if (!src.trim()) return fail(res, 400, "translation_input_empty"), true;
        const len = countCodePoints(src);
        if (len > mockLimits.max_segment_chars) {
          return fail(res, 400, "translation_segment_too_long"), true;
        }
        totalChars += len;
      }
      if (totalChars > mockLimits.max_total_chars) {
        return fail(res, 400, "translation_total_too_long"), true;
      }

      let aborted = false;
      res.on("close", () => {
        aborted = true;
      });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");
      res.flushHeaders?.();
      const writeEvent = (ev: Record<string, unknown>) => {
        if (aborted || res.writableEnded || res.destroyed) return;
        res.write(JSON.stringify(ev) + "\n");
      };

      const targetLang = body.target_lang || "zh-CN";
      const allSource = segs.map((s) => String(s.source || "")).join(" ");
      const deeplChannel = state.channels.find(
        (c) => c.kind === "deepl" && c.enabled && state.routeOrder.includes(c.id),
      );
      const isDeeplSegment = (src: string) =>
        Boolean(deeplChannel) &&
        (src.includes("[DEEPL]") ||
          (body.routing === "cloud-only" && state.health[deeplChannel!.id]?.state === "ok"));
      const deeplDetectedLang = (src: string): string | undefined => {
        const lang = detectMockLang(src);
        return lang ? lang.toLowerCase().split("-")[0] : undefined;
      };
      let completed = 0;
      let failed = 0;
      const pending: { index: number; source: string }[] = [];

      for (const seg of segs) {
        const src = String(seg.source || "");
        const idx = seg.index!;
        if (src.includes("[CACHE]") || src === "Hello world" || src === "Cached paragraph") {
          completed++;
          writeEvent({
            type: "segment",
            index: idx,
            translation: mockTranslateText(src, targetLang),
            channel: "cache",
            source_kind: "local-cache",
          });
        } else if (src.includes("[DICT]")) {
          completed++;
          writeEvent({
            type: "segment",
            index: idx,
            translation: mockTranslateText(src, targetLang),
            channel: "cache",
            source_kind: "pack:core",
          });
        } else {
          pending.push({ index: idx, source: src });
        }
      }

      if (pending.some((p) => p.source.includes("[COLD]"))) {
        writeEvent({
          type: "stage",
          state: "loading",
          stage: "loading_model",
          elapsed_ms: 150,
          estimated_ms: 1800,
        });
      }

      for (const seg of pending) {
        if (aborted) break;
        await sleep(360);
        if (aborted) break;
        if (seg.source.includes("[ALLFAIL]")) {
          failed++;
          writeEvent({
            type: "segment",
            index: seg.index,
            error: "cloud_upstream_forbidden",
            route_id: "ch_mock",
          });
          continue;
        }
        if (seg.source.includes("[RATELIMIT]")) {
          failed++;
          writeEvent({
            type: "segment",
            index: seg.index,
            error: "cloud_rate_limited",
            route_id: "ch_mock",
            retry_after_seconds: 5,
          });
          continue;
        }
        if (seg.source.includes("[FAIL]") && !streamFailedOnce.has(seg.source)) {
          if (streamFailedOnce.size >= 50) streamFailedOnce.clear();
          streamFailedOnce.add(seg.source);
          failed++;
          writeEvent({
            type: "segment",
            index: seg.index,
            error: "cloud_rate_limited",
            route_id: "ch_mock",
            retry_after_seconds: 5,
          });
          continue;
        }
        completed++;
        const useDeepl = isDeeplSegment(seg.source);
        const segEvent: Record<string, unknown> = {
          type: "segment",
          index: seg.index,
          translation: mockTranslateText(seg.source.replace(/\[DEEPL\]\s*/g, ""), targetLang),
          channel: useDeepl || seg.source.includes("[COLD]") ? "cloud" : "local",
          route_id: useDeepl ? deeplChannel!.id : seg.source.includes("[COLD]") ? "ch_mock" : "local",
        };
        if (useDeepl) {
          const detected = deeplDetectedLang(seg.source);
          if (detected) segEvent.detected_source_lang = detected;
        }
        writeEvent(segEvent);
      }

      if (!aborted) {
        const doneEvent: Record<string, unknown> = { type: "done", completed, failed };
        const detected = detectMockLang(allSource);
        if (detected) doneEvent.detected_source_lang = detected;
        writeEvent(doneEvent);
        res.end();
      }
      return true;
    }

    if (
      path === "/api/v1/translate" &&
      method === "POST" &&
      (mockOcrMode === "installed" ||
        mockOcrMode === "fail_all" ||
        mockOcrMode === "partial_fail" ||
        mockOcrMode === "confirm" ||
        mockOcrMode === "no_source")
    ) {
      const raw = await readBody(req);
      const body = parseJSON<{
        image_base64?: string;
        confirm_cloud_image?: boolean;
        routing?: string;
      }>(raw);
      if (body?.image_base64) {
        if (mockOcrMode === "no_source") {
          await sleep(140);
          send(res, 200, {
            segments: [
              {
                source: "Mistral OCR Test 2026 Hello world! Local OCR works. 你好世界，本地文字识别测试。 Order #12345 金额：99.50 元",
                raw_source: "Mistral OCR Test 2026\nHello world! Local OCR works.\n你好世界，本地文字识别测试。\nOrder #12345 金额：99.50 元",
                box: [0.08, 0.14, 0.92, 0.86],
                error: "install_engine_and_model_first",
              },
            ],
            ocr_text: "Mistral OCR Test 2026 Hello world! Local OCR works. 你好世界，本地文字识别测试。 Order #12345 金额：99.50 元",
            ocr_raw_text: "Mistral OCR Test 2026\nHello world! Local OCR works.\n你好世界，本地文字识别测试。\nOrder #12345 金额：99.50 元",
            ocr_ms: 82,
            detected_source_lang: "en",
          });
          return true;
        }
        if (mockOcrMode === "fail_all") {
          await sleep(140);
          send(res, 200, {
            segments: [
              {
                source: "First line failed",
                raw_source: "First line failed",
                box: [0.08, 0.2, 0.9, 0.35],
                error: "cloud_upstream_forbidden",
              },
              {
                source: "Second line failed",
                raw_source: "Second line failed",
                box: [0.08, 0.45, 0.9, 0.6],
                error: "cloud_quota_exhausted",
              },
            ],
            ocr_text: "First line failed\n\nSecond line failed",
            ocr_raw_text: "First line failed\nSecond line failed",
            ocr_ms: 68,
            detected_source_lang: "en",
          });
          return true;
        }
        if (mockOcrMode === "partial_fail") {
          await sleep(140);
          send(res, 200, {
            segments: [
              {
                source: "Welcome back",
                raw_source: "Welcome back",
                box: [0.08, 0.16, 0.6, 0.3],
                translation: "欢迎回来",
                channel: "cloud",
              },
              {
                source: "Settings panel",
                raw_source: "Settings panel",
                box: [0.08, 0.4, 0.65, 0.56],
                error: "cloud_rate_limited",
              },
              {
                source: "Export image",
                raw_source: "Export image",
                box: [0.08, 0.64, 0.65, 0.78],
                error: "cloud_upstream_forbidden",
              },
            ],
            ocr_text: "Welcome back\n\nSettings panel\n\nExport image",
            ocr_raw_text: "Welcome back\nSettings panel\nExport image",
            ocr_ms: 74,
            detected_source_lang: "en",
          });
          return true;
        }
        const samples = loadOcrSamples();
        const imgHash = decodeImageSha256(body.image_base64);
        const matched =
          (mockOcrSampleId && samples.find((s) => s.id === mockOcrSampleId)) ||
          (imgHash && samples.find((s) => s.sha256 === imgHash)) ||
          null;
        mockOcrCalls.push({
          confirm_cloud_image: !!body.confirm_cloud_image,
          routing: body.routing,
          sample: matched?.id,
        });
        await sleep(160);
        if (matched) {
          const ocrText = matched.segments.map((s) => s.source).join("\n\n");
          const ocrRawText = matched.segments.map((s) => s.raw_source).join("\n");
          send(res, 200, {
            segments: matched.segments,
            ocr_text: ocrText,
            ocr_raw_text: ocrRawText,
            ocr_ms: 82,
            detected_source_lang: matched.detected_source_lang,
          });
          return true;
        }
        if (!body.confirm_cloud_image) {
          send(res, 200, {
            segments: [
              {
                source: "Sample screenshot headline",
                raw_source: "Sample screenshot headline",
                box: [0.08, 0.25, 0.92, 0.55],
                error: "cloud_image_confirmation_required",
              },
            ],
            ocr_text: "Sample screenshot headline",
            ocr_raw_text: "Sample screenshot headline",
            ocr_ms: 82,
            cloud_confirmation_required: true,
          });
          return true;
        }
        send(res, 200, {
          segments: [
            {
              source: "Sample screenshot headline",
              raw_source: "Sample screenshot headline",
              box: [0.08, 0.25, 0.92, 0.55],
              translation: "示例截图标题",
              channel: "cloud",
            },
          ],
          ocr_text: "Sample screenshot headline",
          ocr_raw_text: "Sample screenshot headline",
          ocr_ms: 82,
          detected_source_lang: "en",
        });
        return true;
      }
      const { resp, text } = await forwardJSON(backend, req, raw);
      res.statusCode = resp.status;
      res.setHeader("Content-Type", "application/json");
      res.end(text);
      return true;
    }

    if (path === "/api/v1/status" && method === "GET") {
      if (isOpsScenario()) {
        send(res, 200, offlineFallbackStatus());
        return true;
      }
      const upstream = await forwardJSON(backend, req).catch(() => null);
      if (!upstream) {
        send(res, 200, offlineFallbackStatus());
        return true;
      }
      const { resp, json, text } = upstream;
      if (!resp.ok || !json) {
        res.statusCode = resp.status;
        res.setHeader("Content-Type", "application/json");
        res.end(text);
        return true;
      }
      const ocrOverride =
        mockOcrMode === "installed"
          ? { ocr: { ...(json.ocr || {}), installed: true } }
          : mockOcrMode === "missing"
            ? { ocr: { ...(json.ocr || {}), installed: false } }
            : {};
      send(res, 200, { ...json, ...overrides(), ...ocrOverride, extension: extensionOverride(json.extension) });
      return true;
    }

    if (path === "/api/v1/events" && method === "GET") {
      if (isOpsScenario()) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders?.();
        mockSseClients.add(res);
        res.write(`event: status\ndata: ${JSON.stringify(offlineFallbackStatus())}\n\n`);
        const keep = setInterval(() => {
          if (res.writableEnded || res.destroyed) clearInterval(keep);
          else res.write(": keepalive\n\n");
        }, 15000);
        res.on("close", () => {
          clearInterval(keep);
          mockSseClients.delete(res);
        });
        return true;
      }
      const abort = new AbortController();
      res.on("close", () => abort.abort());
      const upstream = await fetch(backend + req.url, { headers: upstreamHeaders(req), signal: abort.signal }).catch(() => null);
      if (!upstream) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.write(`event: status\ndata: ${JSON.stringify(offlineFallbackStatus())}\n\n`);
        mockSseClients.add(res);
        const keep = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(keep);
            mockSseClients.delete(res);
          } else {
            res.write(": keepalive\n\n");
          }
        }, 15000);
        res.on("close", () => {
          clearInterval(keep);
          mockSseClients.delete(res);
        });
        return true;
      }
      if (!upstream.ok || !upstream.body) {
        res.statusCode = upstream.status;
        res.end(await upstream.text());
        return true;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
          const eventLine = frame.split("\n").find((l) => l.startsWith("event: "));
          if (!dataLine) continue;
          let payload: any;
          try {
            payload = JSON.parse(dataLine.slice(6));
          } catch {
            continue;
          }
          const merged = { ...payload, ...overrides(), extension: extensionOverride(payload.extension) };
          res.write(`${eventLine || "event: status"}\ndata: ${JSON.stringify(merged)}\n\n`);
        }
      }
      res.end();
      return true;
    }

    const isMockRoute =
      path.startsWith("/api/v1/channels") ||
      path.startsWith("/api/v1/cache/stats") ||
      path.startsWith("/api/v1/cache/clear") ||
      path.startsWith("/api/v1/stats");
    if (isMockRoute && state.delayMs) {
      await Promise.race([sleep(state.delayMs), new Promise((r) => res.on("close", r))]);
      if (res.writableEnded || res.destroyed) return true;
    }

    if (path === "/api/v1/channels" && method === "GET") {
      send(res, 200, listView());
      return true;
    }

    if (path === "/api/v1/channels/save" && method === "POST") {
      const body = parseJSON<{ channel?: ChannelDraft }>(await readBody(req));
      const draft = body?.channel;
      if (!draft) return fail(res, 400, "invalid_json"), true;
      if (draft.kind !== "llm" && draft.kind !== "deepl") return fail(res, 400, "invalid_channel_kind"), true;
      let base = (draft.base_url || "").trim().replace(/\/+$/, "");
      base = base.replace(/\/(v1beta|v1)(\/(chat\/completions|responses|messages))?$/, "").replace(/\/(chat\/completions|responses|messages)$/, "");
      if (!/^https:\/\//.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(base)) {
        return fail(res, 400, "invalid_endpoint"), true;
      }
      if (draft.kind === "llm" && !draft.model?.trim()) return fail(res, 400, "model_required"), true;
      const existing = draft.id ? state.channels.find((c) => c.id === draft.id) : undefined;
      if (draft.id && !existing) return fail(res, 404, "channel_not_found"), true;
      const next: ChannelView = {
        id: existing?.id || randomId(),
        label: draft.label?.trim() || new URL(base).host,
        kind: draft.kind,
        protocol: draft.kind === "llm" ? draft.protocol || "auto" : undefined,
        base_url: base,
        has_key: draft.api_key === null ? false : draft.api_key ? true : existing?.has_key ?? false,
        model: draft.kind === "llm" ? draft.model.trim() : undefined,
        enabled: draft.enabled,
        detected: draft.detected ? { ...(existing?.detected || {}), ...draft.detected } : existing?.detected,
        models: draft.models ?? existing?.models,
        params: draft.params
          ? {
              temperature: draft.params.temperature ?? 0,
              temperature_set: Boolean(draft.params.temperature_set),
              max_tokens: draft.params.max_tokens ?? 0,
              disable_thinking: draft.params.disable_thinking ?? true,
            }
          : existing?.params || { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true },
      };
      if (existing) {
        Object.assign(existing, next);
        if (next.enabled && state.health[next.id]?.state === "failed") state.health[next.id] = { state: "ok" };
      } else {
        state.channels.push(next);
        state.routeOrder.push(next.id);
        state.health[next.id] = { state: "ok" };
      }
      send(res, 200, { ok: true, channel: channelView(existing || next), route_order: state.routeOrder });
      return true;
    }

    if (path === "/api/v1/channels/delete" && method === "POST") {
      const body = parseJSON<{ id?: string }>(await readBody(req));
      const idx = state.channels.findIndex((c) => c.id === body?.id);
      if (idx < 0) return fail(res, 404, "channel_not_found"), true;
      state.channels.splice(idx, 1);
      state.routeOrder = state.routeOrder.filter((id) => id !== body?.id);
      send(res, 200, { ok: true, route_order: state.routeOrder });
      return true;
    }

    if (path === "/api/v1/channels/order" && method === "POST") {
      const body = parseJSON<{ route_order?: string[]; cold_start_fastlane?: boolean }>(await readBody(req));
      const order = body?.route_order;
      if (!Array.isArray(order)) return fail(res, 400, "invalid_route_order"), true;
      const valid = new Set(["local", ...state.channels.map((c) => c.id)]);
      if (new Set(order).size !== order.length || order.some((id) => !valid.has(id))) {
        return fail(res, 400, "invalid_route_order"), true;
      }
      state.routeOrder = [...order];
      if (typeof body?.cold_start_fastlane === "boolean") state.coldStartFastlane = body.cold_start_fastlane;
      send(res, 200, { ok: true, route_order: state.routeOrder, cold_start_fastlane: state.coldStartFastlane });
      return true;
    }

    if (path === "/api/v1/channels/models" && method === "POST") {
      const body = parseJSON<{ id?: string; kind?: string; protocol?: string; base_url?: string; api_key?: string }>(await readBody(req));
      if (!body?.id && body?.kind) {
        // C2 ① 草稿拉取：不带 id，不建渠道，只回模型列表。
        await sleep(700);
        if (!body.api_key?.trim()) return fail(res, 400, "cloud_key_required"), true;
        if (body.kind !== "llm") return fail(res, 400, "models_not_supported"), true;
        if (body.base_url?.includes("fail-models")) {
          return fail(res, 502, "http_502", "GET https://fail-models.example.com/v1/models -> 502 Bad Gateway"), true;
        }
        if (body.api_key?.includes("bad-key")) {
          return fail(res, 502, "cloud_auth_rejected", "HTTP 401 Invalid API key"), true;
        }
        const ids = [
          "claude-haiku-5-5",
          "claude-sonnet-5-5",
          "forbidden-model",
          "quota-model",
          "param-fail-model",
          "rate-limit-model",
          "gpt-5.4-mini",
          "gemini-3-flash",
        ];
        send(res, 200, { ok: true, models: { fetched_at: new Date().toISOString(), items: ids.map((id) => ({ id, status: "untested" })) } });
        return true;
      }
      const ch = state.channels.find((c) => c.id === body?.id);
      if (!ch) return fail(res, 404, "channel_not_found"), true;
      const hasOverride =
        body?.base_url !== undefined ||
        body?.protocol !== undefined ||
        body?.api_key !== undefined ||
        body?.kind !== undefined;
      await sleep(700);
      const effectiveKind = body?.kind || ch.kind;
      const effectiveHasKey = Boolean(body?.api_key?.trim()) || ch.has_key;
      if (!effectiveHasKey) {
        return fail(res, 400, effectiveKind === "deepl" ? "deepl_key_required" : "cloud_key_required"), true;
      }
      if (effectiveKind !== "llm") return fail(res, 400, "models_not_supported"), true;
      if (!hasOverride && state.modelFetchFails.has(ch.id)) {
        return fail(res, 502, "models_fetch_failed", "Bad Gateway"), true;
      }
      const fetched = [
        "claude-haiku-5-5",
        "claude-sonnet-5-5",
        "claude-opus-5-5",
        "forbidden-model",
        "quota-model",
        "param-fail-model",
        "rate-limit-model",
        "gpt-5.4-mini",
        "gpt-5.4",
        "gemini-3-flash",
        "deepseek-v4",
      ];
      if (hasOverride) {
        // C2 ③ 带覆盖字段：一律不落盘，不带 channel 视图。
        send(res, 200, {
          ok: true,
          models: { fetched_at: new Date().toISOString(), items: fetched.map((id) => ({ id, status: "untested" as const })) },
        });
        return true;
      }
      // C2 ② 无覆盖字段：写回渠道并返回 channel。
      const known = new Map((ch.models?.items || []).map((m) => [m.id, m]));
      ch.models = {
        fetched_at: new Date().toISOString(),
        items: fetched.map((id) => known.get(id) || { id, status: "untested" as const }),
      };
      send(res, 200, { ok: true, models: ch.models, channel: channelView(ch) });
      return true;
    }

    if (path === "/api/v1/channels/test" && method === "POST") {
      const body = parseJSON<{ id?: string; model?: string; kind?: string; protocol?: string; base_url?: string; api_key?: string }>(await readBody(req));
      const simulateModelProbe = (modelId: string, latencyMs: number, proto?: string) => {
        if (modelId === "forbidden-model") {
          return {
            ok: false,
            latency_ms: latencyMs,
            error: "cloud_upstream_forbidden",
            detail: "Upstream access forbidden, please contact administrator",
          };
        }
        if (modelId === "quota-model") {
          return {
            ok: false,
            latency_ms: latencyMs,
            error: "cloud_quota_exhausted",
            detail: "Insufficient quota",
          };
        }
        if (modelId === "param-fail-model") {
          return {
            ok: false,
            latency_ms: latencyMs,
            error: "cloud_param_unsupported",
            detail: "claude-haiku-5-5 does not support non-default temperature",
          };
        }
        if (modelId === "rate-limit-model") {
          return {
            ok: false,
            latency_ms: latencyMs,
            error: "cloud_rate_limited",
            detail: "Too many requests, please retry later",
          };
        }
        if (modelId === "claude-haiku-5-5" || modelId === "adapt-temp-model") {
          return {
            ok: true,
            protocol: proto,
            latency_ms: latencyMs,
            sample: "你好，世界。",
            adaptations: ["omit_temperature"],
          };
        }
        return null;
      };
      if (!body?.id && body?.kind) {
        // C2 ① 草稿测试：不落盘，只回结果。
        await sleep(500);
        if (!body.api_key?.trim()) {
          return fail(res, 400, body.kind === "deepl" ? "deepl_key_required" : "cloud_key_required"), true;
        }
        if (body.api_key?.includes("bad-key")) {
          send(res, 200, {
            ok: false,
            latency_ms: 210,
            error: body.kind === "deepl" ? "deepl_auth_rejected" : "cloud_auth_rejected",
            detail: "Invalid API key",
          });
          return true;
        }
        const protocol = body.kind === "deepl" ? undefined : body.protocol && body.protocol !== "auto" ? body.protocol : guessProtocol(body.model || "");
        const sim = simulateModelProbe(body.model || "", 420, protocol);
        send(res, 200, sim ?? { ok: true, protocol, latency_ms: 612, sample: "你好，世界。" });
        return true;
      }
      const ch = state.channels.find((c) => c.id === body?.id);
      if (!ch) return fail(res, 404, "channel_not_found"), true;
      const hasOverride =
        body?.base_url !== undefined ||
        body?.protocol !== undefined ||
        body?.api_key !== undefined ||
        body?.kind !== undefined;
      const effectiveKind = body?.kind || ch.kind;
      const effectiveProtocol = body?.protocol || ch.protocol;
      const effectiveHasKey = Boolean(body?.api_key?.trim()) || ch.has_key;
      const model = body?.model || ch.model || "";
      const latency = 380 + Math.round(Math.random() * 400);
      await sleep(Math.min(latency, 600));
      if (hasOverride) {
        // C2 ③ 带覆盖字段：一律不落盘、不改熔断、不写探测结果。
        if (!effectiveHasKey) {
          send(res, 200, { ok: false, latency_ms: latency, error: effectiveKind === "deepl" ? "deepl_key_required" : "cloud_key_required" });
          return true;
        }
        if (body?.api_key?.includes("bad-key")) {
          send(res, 200, {
            ok: false,
            latency_ms: latency,
            error: effectiveKind === "deepl" ? "deepl_auth_rejected" : "cloud_auth_rejected",
            detail: "Invalid API key",
          });
          return true;
        }
        const protocol =
          effectiveKind === "deepl"
            ? undefined
            : effectiveProtocol && effectiveProtocol !== "auto"
              ? effectiveProtocol
              : guessProtocol(model);
        const sim = simulateModelProbe(model, latency, protocol);
        send(res, 200, sim ?? { ok: true, protocol, latency_ms: latency, sample: "你好，世界。" });
        return true;
      }
      // C2 ② 无覆盖字段：写回测试结果与探测协议。
      const protocol = ch.kind === "deepl" ? undefined : ch.protocol && ch.protocol !== "auto" ? ch.protocol : guessProtocol(model);
      const sim = ch.has_key ? simulateModelProbe(model, latency, protocol) : null;
      const items = ch.models?.items || [];
      const item = items.find((m) => m.id === model);
      const authFailed = state.health[ch.id]?.state === "failed" && ch.has_key;
      const keyMissing = !ch.has_key;
      const failed = sim ? !sim.ok : keyMissing || authFailed || item?.status === "failed";
      const error = sim
        ? sim.error
        : keyMissing
          ? ch.kind === "deepl"
            ? "deepl_key_required"
            : "cloud_key_required"
          : authFailed
            ? ch.kind === "deepl"
              ? "deepl_auth_rejected"
              : "cloud_auth_rejected"
            : item?.error || "http_404";
      const detail = sim
        ? sim.detail
        : failed && !keyMissing
          ? authFailed
            ? "Wrong endpoint or invalid API key"
            : "model_not_found"
          : undefined;
      if (!failed && protocol && model) ch.detected = { ...(ch.detected || {}), [model]: protocol };
      if (item) {
        item.status = failed ? "failed" : "ok";
        item.error = failed ? error : undefined;
        item.tested_at = new Date().toISOString();
        item.latency_ms = failed ? undefined : latency;
        if (!failed && sim && "adaptations" in sim && sim.adaptations) {
          item.adaptations = [...new Set([...(item.adaptations || []), ...sim.adaptations])];
        }
      }
      if (!failed && model === ch.model && state.health[ch.id]?.state === "half_open") {
        state.health[ch.id] = { state: "ok" };
      }
      send(
        res,
        200,
        failed
          ? { ok: false, latency_ms: latency, error, detail, channel: channelView(ch) }
          : {
              ok: true,
              protocol,
              latency_ms: latency,
              sample: "你好，世界。",
              ...(sim && "adaptations" in sim && sim.adaptations ? { adaptations: sim.adaptations } : {}),
              channel: channelView(ch),
            },
      );
      return true;
    }

    if (path === "/api/v1/glossary" && method === "GET") {
      const enabledModels = state.channels
        .filter((c) => c.enabled && c.kind === "llm")
        .flatMap((c, ci) => {
          const items = [c.model, ...(c.models?.items || []).map((m) => m.id)].filter(Boolean) as string[];
          const uniq = [...new Set(items)].filter((m) => !/HY-MT|Hunyuan/i.test(m));
          return uniq.map((m, mi) => ({
            channel_id: c.id,
            channel_label: c.label,
            model: m,
            label: `${c.label} · ${m}`,
            is_default: ci === 0 && mi === 0,
          }));
        });
      send(res, 200, {
        target_lang: "zh-CN",
        entries: mockGlossaryEntries.filter((e) => e.status !== "rejected"),
        counts: mockGlossaryCounts(),
        limit: 2000,
        protected_terms: ["mistral"],
        curate_config: mockCurateConfig,
        curate_state: {
          last_cache_created_at: mockGlossaryNow - 3600000,
          last_run_at: mockGlossaryNow - 1800000,
          daily_day: new Date().toISOString().slice(0, 10),
          daily_calls: 1,
          total_runs: 1,
        },
        curate_models: enabledModels,
        batches: mockGlossaryBatches,
      });
      return true;
    }

    if (path === "/api/v1/glossary/save" && method === "POST") {
      const body = parseJSON<any>(await readBody(req));
      if (!body) return fail(res, 400, "invalid_json"), true;
      const now = Date.now();
      const idx = body.id ? mockGlossaryEntries.findIndex((e) => e.id === body.id) : -1;
      if (idx >= 0) {
        mockGlossaryEntries[idx] = {
          ...mockGlossaryEntries[idx],
          en: body.en ?? mockGlossaryEntries[idx].en,
          en_norm: String(body.en ?? mockGlossaryEntries[idx].en).trim().toLowerCase(),
          translation: body.keep_original ? "" : String(body.translation || ""),
          keep_original: Boolean(body.keep_original),
          source: "manual",
          status: body.status || mockGlossaryEntries[idx].status,
          updated_at: now,
        };
        send(res, 200, { ok: true, entry: mockGlossaryEntries[idx] });
      } else {
        const entry = {
          id: mockGlossaryNextId++,
          en: String(body.en || "").trim(),
          en_norm: String(body.en || "").trim().toLowerCase(),
          target_lang: body.target_lang || "zh-CN",
          translation: body.keep_original ? "" : String(body.translation || ""),
          keep_original: Boolean(body.keep_original),
          source: "manual",
          status: "active",
          confidence: 1,
          examples: [] as string[],
          created_at: now,
          updated_at: now,
        };
        mockGlossaryEntries.unshift(entry);
        send(res, 200, { ok: true, entry });
      }
      return true;
    }

    if (path === "/api/v1/glossary/delete" && method === "POST") {
      const body = parseJSON<{ id?: number }>(await readBody(req));
      mockGlossaryEntries = mockGlossaryEntries.filter((e) => e.id !== body?.id);
      send(res, 200, { ok: true });
      return true;
    }

    if (path === "/api/v1/glossary/adopt" && method === "POST") {
      const body = parseJSON<{ id?: number; all?: boolean }>(await readBody(req));
      let adopted = 0;
      for (const e of mockGlossaryEntries) {
        if (e.status === "pending" && (body?.all || e.id === body?.id)) {
          e.status = "active";
          e.updated_at = Date.now();
          adopted++;
        }
      }
      send(res, 200, { ok: true, adopted });
      return true;
    }

    if (path === "/api/v1/glossary/reject" && method === "POST") {
      const body = parseJSON<{ id?: number }>(await readBody(req));
      const target = mockGlossaryEntries.find((e) => e.id === body?.id);
      if (target) target.status = "rejected";
      send(res, 200, { ok: true, entry: target });
      return true;
    }

    if (path === "/api/v1/glossary/import" && method === "POST") {
      const body = parseJSON<any>(await readBody(req));
      const lines = typeof body?.text === "string"
        ? body.text.split(/\r?\n/).map((s: string) => s.trim()).filter((s: string) => s && !s.startsWith("#") && s.includes("="))
        : [];
      let added = 0;
      for (const line of lines) {
        const [en, dst] = line.split("=", 2);
        const norm = en.trim().toLowerCase();
        if (mockGlossaryEntries.some((e) => e.en_norm === norm && e.source === "manual")) continue;
        mockGlossaryEntries.unshift({
          id: mockGlossaryNextId++,
          en: en.trim(),
          en_norm: norm,
          target_lang: "zh-CN",
          translation: dst.trim() === "保留原文" ? "" : dst.trim(),
          keep_original: dst.trim() === "保留原文",
          source: "seed",
          status: "pending",
          confidence: 0.85,
          examples: [],
          created_at: Date.now(),
          updated_at: Date.now(),
        });
        added++;
      }
      send(res, 200, { ok: true, added, skipped_manual: 0, skipped_limit: 0, skipped_invalid: 0 });
      return true;
    }

    if (path === "/api/v1/glossary/curate/config" && method === "POST") {
      const body = parseJSON<any>(await readBody(req));
      if (body) Object.assign(mockCurateConfig, body);
      send(res, 200, { ok: true, curate_config: mockCurateConfig });
      return true;
    }

    if (path === "/api/v1/glossary/curate/run" && method === "POST") {
      const op = {
        id: "op_curate_" + Date.now(),
        kind: "glossary_curate",
        state: "running" as const,
        progress: 1,
        total: 3,
        step: "curating",
        trace_id: "mock",
        updated_at: new Date().toISOString(),
      };
      state.operations = [...(state.operations || []), op];
      send(res, 200, { ok: true, operation: op });
      return true;
    }

    if (path === "/api/v1/glossary/batches/undo" && method === "POST") {
      const body = parseJSON<{ batch_id?: string }>(await readBody(req));
      const b = mockGlossaryBatches.find((x) => x.id === body?.batch_id);
      if (b) b.status = "undone";
      send(res, 200, { ok: true, reverted: 2 });
      return true;
    }

    if (path === "/api/v1/stats" && method === "GET") {
      const urlObj = new URL(req.url || path, "http://127.0.0.1");
      const rawWin = urlObj.searchParams.get("window") || "today";
      if (!["today", "1h", "24h", "48h"].includes(rawWin)) {
        fail(res, 400, "invalid_request");
        return true;
      }
      send(res, 200, buildMockStats(state.scenario, rawWin as "today" | "1h" | "24h" | "48h"));
      return true;
    }

    if (path === "/api/v1/cache/stats" && method === "GET") {
      send(res, 200, state.cache);
      return true;
    }

    if (path === "/api/v1/cache/clear" && method === "POST") {
      const body = parseJSON<{ scope?: string; route_id?: string; model?: string; all?: boolean }>(await readBody(req));
      if (!body) return fail(res, 400, "invalid_json"), true;
      const keys = ["scope", "route_id", "model", "all"].filter((k) => (body as any)[k] !== undefined && (body as any)[k] !== "");
      if (keys.length !== 1) return fail(res, 400, "invalid_clear_target"), true;
      await sleep(400);
      const before = state.cache.scopes.length;
      state.cache.scopes = body.all
        ? []
        : state.cache.scopes.filter((s) =>
            body.scope ? s.scope !== body.scope : body.route_id ? s.route_id !== body.route_id : s.model !== body.model);
      state.cache.used_bytes = state.cache.scopes.reduce((sum, s) => sum + s.bytes, 0);
      send(res, 200, { ok: true, cleared: before - state.cache.scopes.length, vacuumed: !!body.all });
      return true;
    }

    if (path === "/api/v1/settings" && method === "POST") {
      const raw = await readBody(req);
      const body = parseJSON<Record<string, unknown>>(raw);
      if (body && isOpsScenario() && typeof body.backend === "string") {
        state.backend = body.backend as MockState["backend"];
        delete body.backend;
        if (!Object.keys(body).length) {
          send(res, 200, { ok: true });
          return true;
        }
      }
      if (body && typeof body.cache_fallback_any === "boolean") {
        state.cacheFallbackAny = body.cache_fallback_any;
        delete body.cache_fallback_any;
        if (!Object.keys(body).length) {
          send(res, 200, { ok: true });
          return true;
        }
      }
      const upstream = await forwardJSON(backend, req, body ? Buffer.from(JSON.stringify(body)) : raw).catch(() => null);
      if (!upstream) {
        if (body) Object.assign(offlineSettings, body);
        send(res, 200, { ok: true });
        return true;
      }
      const { resp, text } = upstream;
      res.statusCode = resp.status;
      res.setHeader("Content-Type", "application/json");
      res.end(text);
      return true;
    }

    const pairMatch = /^\/api\/v1\/extension\/pair\/(approve|reject|revoke)$/.exec(path);
    if (pairMatch && method === "POST") {
      const raw = await readBody(req);
      const body = parseJSON<{ request_id?: string; id?: string }>(raw);
      const ticket = state.pairings.find((p) => p.request_id === body?.request_id);
      const grant = state.grants.find((g) => g.id === body?.id);
      if (pairMatch[1] === "revoke" && grant) {
        state.grants = state.grants.filter((g) => g !== grant);
        send(res, 200, { ok: true });
        return true;
      }
      if (ticket && pairMatch[1] !== "revoke") {
        state.pairings = state.pairings.filter((p) => p !== ticket);
        if (pairMatch[1] === "approve") {
          state.grants.push({
            id: "g" + Date.now(),
            client_type: ticket.client_type,
            client_id: ticket.client_id,
            label: ticket.client_label,
            version: ticket.version,
            created_at: new Date().toISOString(),
            connected_recent: true,
            last_seen_at: new Date().toISOString(),
            reported_version: ticket.version,
          });
        }
        send(res, 200, { ok: true });
        return true;
      }
      const { resp, text } = await forwardJSON(backend, req, raw);
      res.statusCode = resp.status;
      res.setHeader("Content-Type", "application/json");
      res.end(text);
      return true;
    }

    return false;
  }

  return {
    name: "mistral-dev-mock",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        handle(req as Req, res).then(
          (handled) => {
            if (!handled) next();
          },
          (err) => {
            if (!res.headersSent) fail(res, 502, "mock_upstream_failed", String(err?.message || err));
            else res.end();
          },
        );
      });
    },
  };
}
