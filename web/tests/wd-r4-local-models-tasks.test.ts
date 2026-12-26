import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyTableQuery } from "../src/ui/data-table-model";
import type { CatalogAsset, DeploymentView, DeviceInfoResponse, OperationItem, StatusResponse } from "../src/types";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, "..");
const RUNTIME_TAB_PATH = path.join(WEB_ROOT, "src", "pages", "local-models", "RuntimeTab.tsx");
const TASKS_TAB_PATH = path.join(WEB_ROOT, "src", "pages", "tasks", "TasksTab.tsx");
const LOGS_TAB_PATH = path.join(WEB_ROOT, "src", "pages", "tasks", "LogsTab.tsx");
const DIAG_DIALOG_PATH = path.join(WEB_ROOT, "src", "pages", "tasks", "DiagnosticsDialog.tsx");

const GIB = 1024 * 1024 * 1024;

function makeDep(overrides: Partial<DeploymentView> = {}): DeploymentView {
  return {
    id: "default",
    default: true,
    model: "fixture.gguf",
    model_version: "v1",
    backend: "cpu",
    auto_start: true,
    idle_minutes: 30,
    tuning: {},
    fingerprint: "fp-1",
    status: {
      state: "stopped",
      backend: "cpu",
      model: "fixture.gguf",
      revision: "r1",
      updated_at: "2026-12-26T00:00:00Z",
      active: 0,
      requests: 0,
    },
    ...overrides,
  };
}

function makeModel(overrides: Partial<CatalogAsset> = {}): CatalogAsset {
  return {
    id: "fixture.gguf",
    kind: "model",
    version: "v1",
    format: "gguf",
    size: 43,
    sha256: "abc123",
    ...overrides,
  };
}

function makeOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "op-1",
    kind: "install",
    state: "running",
    progress: 0,
    total: 0,
    step: "downloading",
    trace_id: "trace-1",
    updated_at: "2026-12-26T12:00:00.000Z",
    ...overrides,
  };
}

function makeDevice(overrides: Partial<DeviceInfoResponse> = {}): DeviceInfoResponse {
  return {
    os: "windows",
    arch: "amd64",
    cpu: true,
    metal: false,
    cuda: true,
    vc_runtime: true,
    cpu_cores: 24,
    memory: "64 GiB",
    memory_bytes: Math.round(64 * GIB),
    available_bytes: Math.round(16 * GIB),
    gpus: ["NVIDIA GeForce RTX 3070"],
    gpu_details: [
      {
        name: "NVIDIA GeForce RTX 3070",
        driver: "621.47",
        total_bytes: 8 * GIB,
        available_bytes: Math.round(4.7 * GIB),
      },
    ],
    ...overrides,
  };
}

test("WD-R4 #1: localModelsTabBadges 口径覆盖正常、实例故障、运行时安装失败", async () => {
  const mod = (await import("../src/pages/local-models/instances-view")) as {
    localModelsTabBadges: (
      data: Pick<StatusResponse, "deployments" | "operations">,
    ) => {
      instances: { count: number; tone?: "fault" };
      runtime?: { count: number; tone: "fault" };
    };
  };

  // 1. 正常态：实例显示总数且无 tone，运行时无角标
  const normal = mod.localModelsTabBadges({
    deployments: [
      makeDep({ id: "backup-inst", default: false }),
      makeDep({ id: "default", default: true, status: { ...makeDep().status, state: "running" } }),
    ],
    operations: [],
  });
  assert.deepEqual(normal.instances, { count: 2, tone: undefined });
  assert.equal(normal.runtime, undefined);

  // 2. 实例故障（1 失败 + 1 停止）：实例角标 count=1, tone="fault"
  const instFault = mod.localModelsTabBadges({
    deployments: [
      makeDep({ id: "backup-inst", default: false, status: { ...makeDep().status, state: "stopped" } }),
      makeDep({ id: "default", default: true, status: { ...makeDep().status, state: "failed" } }),
    ],
    operations: [],
  });
  assert.deepEqual(instFault.instances, { count: 1, tone: "fault" });
  assert.equal(instFault.runtime, undefined);

  // 3. 运行时安装失败（无故障实例）：红标挂 runtime，不挂 instances
  const runtimeFault = mod.localModelsTabBadges({
    deployments: [
      makeDep({ id: "backup-inst", default: false }),
      makeDep({ id: "default", default: true }),
    ],
    operations: [
      makeOp({ id: "eng-fail", kind: "install", asset_kind: "engine", state: "failed" }),
    ],
  });
  assert.deepEqual(runtimeFault.instances, { count: 2, tone: undefined });
  assert.deepEqual(runtimeFault.runtime, { count: 1, tone: "fault" });

  // 4. 同时存在实例故障与运行时失败
  const both = mod.localModelsTabBadges({
    deployments: [
      makeDep({ id: "a", default: false, status: { ...makeDep().status, state: "cooldown" } }),
      makeDep({ id: "b", default: true, status: { ...makeDep().status, state: "running" } }),
    ],
    operations: [
      makeOp({ id: "eng-int", kind: "install", asset_kind: "engine", state: "interrupted" }),
    ],
  });
  assert.deepEqual(both.instances, { count: 1, tone: "fault" });
  assert.deepEqual(both.runtime, { count: 1, tone: "fault" });
});

test("WD-R4 #2: formatInstanceFootprint & formatInstancePort 仅运行态显示预计占用/未知端口", async () => {
  const mod = (await import("../src/pages/local-models/instances-view")) as {
    formatInstanceFootprint: (
      dep: Pick<DeploymentView, "model" | "model_version" | "backend" | "status">,
      installedModels: readonly CatalogAsset[],
      lang?: string | null,
    ) => string;
    formatInstancePort: (
      dep: Pick<DeploymentView, "status">,
      lang?: string | null,
    ) => string;
  };

  const models = [makeModel({ id: "fixture.gguf", version: "v1", size: 43 })];
  const runningCpu = makeDep({
    backend: "cpu",
    status: { ...makeDep().status, state: "running", backend: "cpu" },
  });
  assert.equal(mod.formatInstanceFootprint(runningCpu, models, "zh-CN"), "预计 512 MiB（内存）");
  assert.equal(mod.formatInstanceFootprint(runningCpu, models, "en"), "Est. 512 MiB (RAM)");
  // WH-E3 #10 业务规则变更：缺失端口统一显示「—」（不再混写「未知」/「Unknown」），有 port 时显示真实端口
  assert.equal(mod.formatInstancePort(runningCpu, "zh-CN"), "—");
  assert.equal(mod.formatInstancePort(runningCpu, "en"), "—");

  const runningGpu = makeDep({
    backend: "cuda",
    status: { ...makeDep().status, state: "running", backend: "cuda" },
  });
  assert.equal(mod.formatInstanceFootprint(runningGpu, models, "zh-CN"), "预计 512 MiB（显存）");
  assert.equal(mod.formatInstanceFootprint(runningGpu, models, "en"), "Est. 512 MiB (VRAM)");

  // 负向：stopped / failed / cooldown / stopping 绝不显示数字占用，端口显示 —
  for (const state of ["stopped", "failed", "cooldown", "stopping"] as const) {
    const dep = makeDep({ status: { ...makeDep().status, state } });
    const fp = mod.formatInstanceFootprint(dep, models, "zh-CN");
    assert.equal(fp, "—", `state=${state} should display —, got ${fp}`);
    assert.doesNotMatch(fp, /\d/);
    assert.equal(mod.formatInstancePort(dep, "zh-CN"), "—");
  }
});

test("WD-R4 #3 & #4: formatRuntimeVersionLabel 与 formatSystemNotesLine 人话化", async () => {
  const mod = (await import("../src/pages/local-models/device-view")) as {
    formatRuntimeVersionLabel: (
      settings: { engine?: string | null; engine_version?: string | null } | null | undefined,
      lang?: string | null,
    ) => string;
    formatSystemNotesLine: (
      deviceInfo: DeviceInfoResponse | null,
      lang?: string | null,
    ) => string | null;
  };

  assert.equal(
    mod.formatRuntimeVersionLabel({ engine: "llama-server.exe", engine_version: "b5120" }, "zh-CN"),
    "b5120",
  );
  // WL-E3 #4 / 条目 10 业务规则变更：版本缺失统一显示「已安装 · 版本 —」（U+2014）
  assert.equal(
    mod.formatRuntimeVersionLabel({ engine: "llama-server.exe", engine_version: "   " }, "zh-CN"),
    "已安装 · 版本 —",
  );
  assert.equal(
    mod.formatRuntimeVersionLabel({ engine: "llama-server.exe", engine_version: "" }, "en"),
    "Installed · version —",
  );
  assert.equal(mod.formatRuntimeVersionLabel({ engine: "" }, "zh-CN"), "未安装");
  assert.equal(mod.formatRuntimeVersionLabel({ engine: "" }, "en"), "Not installed");

  const winOk = mod.formatSystemNotesLine(makeDevice({ os: "windows", vc_runtime: true }), "zh-CN");
  assert.equal(winOk, "Windows 运行库：已安装");
  assert.doesNotMatch(winOk || "", /vcruntime140/i);

  const winMiss = mod.formatSystemNotesLine(makeDevice({ os: "windows", vc_runtime: false }), "zh-CN");
  assert.equal(winMiss, "Windows 运行库：缺失（引擎可能无法启动，需安装微软 VC++ x64 运行库）");
  assert.doesNotMatch(winMiss || "", /vcruntime140/i);
});

test("WD-R4 #5: RuntimeTab 未安装时运行时区块前置并提示安装后才能启动", () => {
  const src = fs.readFileSync(RUNTIME_TAB_PATH, "utf8");
  assert.match(src, /安装后才能启动本地模型/);
  assert.match(src, /engineInstalled\s*\?/);
});

test("WD-R4 #6: buildRecommendReason 统一使用质量/速度维度，不重复适配结论", async () => {
  const mod = await import("../src/pages/local-models/models-view");
  const dev = makeDevice();
  const fit = mod.evaluateModelFit(
    makeModel({ id: "HY-MT1.5-1.8B-Q4_K_M.gguf", size: Math.round(1.06 * GIB) }),
    dev,
    "cpu",
    "zh-CN",
  );
  assert.ok(fit);
  assert.equal(
    mod.buildRecommendReason({ id: "HY-MT1.5-1.8B-Q4_K_M.gguf", recommended: true }, fit, "zh-CN"),
    "质量和速度最均衡",
  );
  const q4 = mod.buildRecommendReason({ id: "HY-MT1.5-1.8B-Q4_K_M.gguf", recommended: false }, fit, "zh-CN");
  const q6 = mod.buildRecommendReason({ id: "HY-MT1.5-1.8B-Q6_K.gguf", recommended: false }, fit, "zh-CN");
  const q8 = mod.buildRecommendReason({ id: "HY-MT1.5-1.8B-Q8_0.gguf", recommended: false }, fit, "zh-CN");
  const fallback = mod.buildRecommendReason({ id: "custom-model.gguf", recommended: false }, fit, "zh-CN");

  for (const text of [q4, q6, q8, fallback]) {
    assert.match(text, /质量/);
    assert.match(text, /速度/);
    assert.doesNotMatch(text, /流畅运行|偏紧|超出/);
  }
});

test("WD-R4 #7 & #8: 已跳过单独成桶、不可用模型直达设置页、按钮样式与箭头", async () => {
  const mod = (await import("../src/pages/tasks/tasks-view")) as {
    taskFilterBucket: (op: Pick<OperationItem, "state" | "step">) => string | null;
    buildTaskFilters: (
      ops: readonly Pick<OperationItem, "state" | "step">[],
      lang?: string | null,
    ) => Array<{ key: string; label: string; test: (row: OperationItem) => boolean }>;
    taskTargetDestination: (
      op: Pick<OperationItem, "kind" | "source"> & Partial<Pick<OperationItem, "state" | "step">>,
      lang?: string | null,
    ) => { route: string; subPath?: string; label: string };
  };

  assert.equal(
    mod.taskFilterBucket({ state: "success", step: "no_active_auto" }),
    "skipped",
  );
  assert.equal(
    mod.taskFilterBucket({ state: "success", step: "curate_model_unavailable" }),
    "skipped",
  );
  assert.equal(
    mod.taskFilterBucket({ state: "success", step: "ready" }),
    "done",
  );

  // 无跳过时不出「已跳过」
  const noSkipFilters = mod.buildTaskFilters([makeOp({ state: "success", step: "ready" })], "zh-CN");
  assert.equal(noSkipFilters.some((f) => f.key === "skipped"), false);

  // 有跳过时单列并计入 skipped 而非 done
  const ops = [
    makeOp({ id: "ok1", state: "success", step: "ready" }),
    makeOp({ id: "sk1", kind: "glossary_curate", state: "success", step: "no_active_auto" }),
    makeOp({ id: "sk2", kind: "glossary_curate", state: "success", step: "curate_model_unavailable" }),
  ];
  const withSkipFilters = mod.buildTaskFilters(ops, "zh-CN");
  const queried = applyTableQuery(
    ops,
    { search: "", filterKey: "done", page: 1, pageSize: 20 },
    { filters: withSkipFilters },
  );
  assert.equal(queried.filterCounts.done, 1);
  assert.equal(queried.filterCounts.skipped, 2);
  assert.deepEqual(
    queried.pageRows.map((o) => o.id),
    ["ok1"],
  );

  // curate_model_unavailable 直达 glossary/curate
  assert.deepEqual(
    mod.taskTargetDestination(
      { kind: "glossary_curate", state: "success", step: "curate_model_unavailable" },
      "zh-CN",
    ),
    { route: "glossary", subPath: "curate", label: "去设置整理模型" },
  );

  const tabSrc = fs.readFileSync(TASKS_TAB_PATH, "utf8");
  assert.match(tabSrc, /IconChevronRight/);
  assert.doesNotMatch(tabSrc, /variant\s*=\s*["']ghost["']/);
});

test("WD-R4 #9: formatTaskTitle 启动实例为空或等于默认模型时显示默认实例", async () => {
  const mod = (await import("../src/pages/tasks/tasks-view")) as {
    formatTaskTitle: (
      op: Pick<OperationItem, "kind" | "asset_kind" | "asset_id" | "deployment_id">,
      lang?: string | null,
      defaultModel?: string | null,
    ) => string;
  };

  assert.equal(
    mod.formatTaskTitle({ kind: "start", deployment_id: "", asset_id: "" }, "zh-CN", "fixture.gguf"),
    "启动实例 · 默认实例",
  );
  assert.equal(
    mod.formatTaskTitle({ kind: "start", deployment_id: "default", asset_id: "" }, "zh-CN", "fixture.gguf"),
    "启动实例 · 默认实例",
  );
  assert.equal(
    mod.formatTaskTitle({ kind: "start", deployment_id: "fixture.gguf", asset_id: "" }, "zh-CN", "fixture.gguf"),
    "启动实例 · 默认实例",
  );
  assert.equal(
    mod.formatTaskTitle({ kind: "start", deployment_id: "", asset_id: "fixture.gguf" }, "zh-CN", "fixture.gguf"),
    "启动实例 · 默认实例",
  );
  assert.equal(
    mod.formatTaskTitle({ kind: "start", deployment_id: "backup-inst", asset_id: "fixture.gguf" }, "zh-CN", "fixture.gguf"),
    "启动实例 · backup-inst",
  );
  assert.equal(
    mod.formatTaskTitle({ kind: "start", deployment_id: "", asset_id: "" }, "en", "fixture.gguf"),
    "Start instance · Default instance",
  );
});

test("WD-R4 #10: diagnostics-view 与 LogsTab/DiagnosticsDialog 文案统一", async () => {
  const mod = (await import("../src/pages/tasks/diagnostics-view")) as {
    humanizeDiagnosticsKey: (key: string, lang?: string | null) => string;
  };
  assert.equal(mod.humanizeDiagnosticsKey("route_health", "zh-CN"), "渠道健康状态");
  assert.equal(mod.humanizeDiagnosticsKey("logs", "zh-CN"), "最近运行日志（已脱敏）");
  assert.doesNotMatch(mod.humanizeDiagnosticsKey("logs", "en"), /tail/i);

  const logsSrc = fs.readFileSync(LOGS_TAB_PATH, "utf8");
  assert.doesNotMatch(logsSrc, /manager\.log|尾部/);
  assert.match(logsSrc, /formatBytes\(/);

  const diagSrc = fs.readFileSync(DIAG_DIALOG_PATH, "utf8");
  assert.match(diagSrc, /密钥与令牌已剔除/);
});
