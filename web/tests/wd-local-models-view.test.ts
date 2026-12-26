import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatCpuMemoryLine,
  formatGpuSummaryLine,
  formatSystemNotesLine,
  getAccelSegmentedOptions,
  getBackendOptions,
  runtimeFailureView,
} from "../src/pages/local-models/device-view";
import { humanizeModelName } from "../src/model-names";
import {
  createInstanceFormSnapshot,
  formatInstanceFootprint,
  formatInstanceSubtitle,
  instancePrimaryAction,
  instanceStatusView,
  isInstanceFormDirty,
  validateInstanceForm,
} from "../src/pages/local-models/instances-view";
import {
  buildRecommendReason,
  countModelUsages,
  estimateDownloadEtaMs,
  evaluateModelFit,
  findActiveDownloadOps,
  formatDownloadEta,
  pickPrimaryDownloadId,
  summarizeInstalledModels,
  usesVramFootprint,
} from "../src/pages/local-models/models-view";
import type { CatalogAsset, DeploymentView, DeviceInfoResponse, OperationItem } from "../src/types";

const GIB = 1024 * 1024 * 1024;

function makeDep(overrides: Partial<DeploymentView> = {}): DeploymentView {
  return {
    id: "default",
    default: true,
    model: "HY-MT1.5-1.8B-Q4_K_M.gguf",
    model_version: "v1",
    backend: "cuda",
    auto_start: true,
    idle_minutes: 30,
    tuning: {},
    fingerprint: "fp-1",
    status: {
      state: "stopped",
      backend: "cuda",
      model: "HY-MT1.5-1.8B-Q4_K_M.gguf",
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
    id: "HY-MT1.5-1.8B-Q4_K_M.gguf",
    kind: "model",
    version: "v1",
    format: "gguf",
    size: Math.round(1.1 * GIB),
    sha256: "abc123",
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
    memory_bytes: Math.round(63.75 * GIB),
    available_bytes: Math.round(15.5 * GIB),
    gpus: ["NVIDIA GeForce RTX 3070"],
    gpu_details: [
      {
        name: "NVIDIA GeForce RTX 3070",
        driver: "621.47",
        total_bytes: 8 * GIB,
        available_bytes: Math.round(4.98 * GIB),
      },
    ],
    ...overrides,
  };
}

test("instancePrimaryAction: 覆盖所有状态与负向用例", () => {
  const ready = { runtimeReady: true, prepRunning: false };
  assert.equal(instancePrimaryAction(makeDep({ status: { ...makeDep().status, state: "stopped" } }), ready), "start");
  assert.equal(instancePrimaryAction(makeDep({ status: { ...makeDep().status, state: "running" } }), ready), "stop");
  assert.equal(instancePrimaryAction(makeDep({ status: { ...makeDep().status, state: "starting" } }), ready), "abort");
  assert.equal(instancePrimaryAction(makeDep({ status: { ...makeDep().status, state: "loading" } }), ready), "abort");
  assert.equal(instancePrimaryAction(makeDep(), { runtimeReady: true, prepRunning: true }), "abort");

  // 负向用例：failed / cooldown 必须返回 reason 而不是 start
  assert.equal(instancePrimaryAction(makeDep({ status: { ...makeDep().status, state: "failed" } }), ready), "reason");
  assert.equal(instancePrimaryAction(makeDep({ status: { ...makeDep().status, state: "cooldown" } }), ready), "reason");

  // 负向用例：运行时未装或无模型时返回 get-model
  assert.equal(instancePrimaryAction(makeDep(), { runtimeReady: false, prepRunning: false }), "get-model");
  assert.equal(instancePrimaryAction(makeDep({ model: "" }), { runtimeReady: true, prepRunning: false }), "get-model");
});

test("isInstanceFormDirty: 改了再改回原值返回 false", () => {
  const dep = makeDep();
  const initial = createInstanceFormSnapshot({
    isCreateMode: false,
    editingDep: dep,
    installedModels: [makeModel()],
    defaultBackend: "auto",
    defaultIdleMinutes: 30,
  });
  assert.equal(isInstanceFormDirty(initial, { ...initial }), false);
  const edited = { ...initial, idleMinutes: 60, kvCache: "512MiB" };
  assert.equal(isInstanceFormDirty(initial, edited), true);
  const reverted = { ...edited, idleMinutes: 30, kvCache: "" };
  assert.equal(isInstanceFormDirty(initial, reverted), false);
});

test("validateInstanceForm: 校验实例 ID、KV Cache 与空闲分钟边界", () => {
  const base = createInstanceFormSnapshot({
    isCreateMode: true,
    editingDep: null,
    installedModels: [makeModel()],
    defaultBackend: "auto",
    defaultIdleMinutes: 30,
  });
  assert.ok(validateInstanceForm({ ...base, id: "default" }, { isDefault: false, lang: "zh-CN" }).id);
  assert.ok(validateInstanceForm({ ...base, id: "new" }, { isDefault: false, lang: "zh-CN" }).id);
  assert.ok(validateInstanceForm({ ...base, id: "-bad" }, { isDefault: false, lang: "zh-CN" }).id);
  assert.equal(validateInstanceForm({ ...base, id: "fast-slot.1" }, { isDefault: false, lang: "zh-CN" }).id, undefined);

  assert.ok(validateInstanceForm({ ...base, id: "ok1", kvCache: "512MB" }, { isDefault: false, lang: "zh-CN" }).kvCache);
  assert.equal(validateInstanceForm({ ...base, id: "ok1", kvCache: "512MiB" }, { isDefault: false, lang: "zh-CN" }).kvCache, undefined);
  assert.equal(validateInstanceForm({ ...base, id: "ok1", kvCache: "2GiB" }, { isDefault: false, lang: "zh-CN" }).kvCache, undefined);
  assert.equal(validateInstanceForm({ ...base, id: "ok1", kvCache: "4096tokens" }, { isDefault: false, lang: "zh-CN" }).kvCache, undefined);

  assert.equal(validateInstanceForm({ ...base, id: "ok1", idleMinutes: 0 }, { isDefault: false, lang: "zh-CN" }).idleMinutes, undefined);
  assert.equal(validateInstanceForm({ ...base, id: "ok1", idleMinutes: 1440 }, { isDefault: false, lang: "zh-CN" }).idleMinutes, undefined);
  assert.ok(validateInstanceForm({ ...base, id: "ok1", idleMinutes: -1 }, { isDefault: false, lang: "zh-CN" }).idleMinutes);
  assert.ok(validateInstanceForm({ ...base, id: "ok1", idleMinutes: 1441 }, { isDefault: false, lang: "zh-CN" }).idleMinutes);
});

test("instanceStatusView / subtitle / footprint: 人话翻译与未知值", () => {
  const running = makeDep({
    status: {
      ...makeDep().status,
      state: "running",
      started_at: "2026-12-26T00:00:00Z",
    },
  });
  const stView = instanceStatusView(running, {
    locale: "zh-CN",
    runtimeReady: true,
    hasEngine: true,
    nowMs: Date.parse("2026-12-26T00:32:00Z"),
  });
  assert.equal(stView.state, "ok");
  assert.match(stView.label, /运行中 · 32 分/);
  assert.equal(stView.detail, "空闲 30 分钟后自动停止");

  const noModel = makeDep({ model: "" });
  assert.equal(formatInstanceSubtitle(noModel, "zh-CN"), "未选择模型");
  assert.equal(formatInstanceFootprint(noModel, [], "zh-CN"), "—");
  const missingView = instanceStatusView(noModel, {
    locale: "zh-CN",
    runtimeReady: false,
    hasEngine: true,
  });
  assert.equal(missingView.needsModelLink, true);
  assert.equal(missingView.detail, "还没有模型");
});

test("models-view: 量化人话、显存/内存适配、汇总、ETA 与主按钮选择", () => {
  assert.equal(humanizeModelName("HY-MT1.5-1.8B-Q4_K_M.gguf", "zh-CN"), "HY-MT1.5-1.8B（4 位量化）");
  assert.equal(humanizeModelName("HY-MT1.5-1.8B-Q8_0.gguf", "zh-CN"), "HY-MT1.5-1.8B（8 位量化）");
  assert.equal(humanizeModelName("custom-weights.bin", "zh-CN"), "custom-weights.bin");

  const gpuDev = makeDevice();
  assert.equal(usesVramFootprint(gpuDev, "auto"), true);
  assert.equal(usesVramFootprint(gpuDev, "cpu"), false);
  const fitVram = evaluateModelFit(makeModel(), gpuDev, "cuda", "zh-CN");
  assert.equal(fitVram?.memoryKind, "vram");
  assert.equal(fitVram?.state, "ok");
  assert.equal(buildRecommendReason({ id: "x", recommended: true }, fitVram, "zh-CN"), "质量和速度最均衡");

  const fitRam = evaluateModelFit(makeModel(), gpuDev, "cpu", "zh-CN");
  assert.equal(fitRam?.memoryKind, "ram");

  const summary = summarizeInstalledModels([makeModel({ size: GIB }), makeModel({ size: 2 * GIB })]);
  assert.deepEqual(summary, { count: 2, totalBytes: 3 * GIB });
  assert.equal(countModelUsages(makeModel(), [makeDep(), makeDep({ id: "b", default: false })]), 2);

  const dlOp: OperationItem = {
    id: "dl-1",
    kind: "install",
    asset_kind: "model",
    asset_id: "m1",
    state: "running",
    progress: 1 * GIB,
    total: 4 * GIB,
    step: "downloading",
    trace_id: "t1",
    updated_at: "2026-12-26T00:01:00Z",
  };
  assert.equal(findActiveDownloadOps([dlOp]).length, 1);
  assert.equal(formatDownloadEta(null, "zh-CN"), "剩余时间未知");
  const eta = estimateDownloadEtaMs(dlOp, {
    startedAtMs: Date.parse("2026-12-26T00:00:00Z"),
    startBytes: 0,
    nowMs: Date.parse("2026-12-26T00:01:00Z"),
  });
  assert.equal(formatDownloadEta(eta, "zh-CN"), "约 3 分");

  const c1 = makeModel({ id: "m1", recommended: false });
  const c2 = makeModel({ id: "m2", recommended: true });
  assert.equal(pickPrimaryDownloadId([c1, c2], []), "m2");
  assert.equal(pickPrimaryDownloadId([c1, c2], [c2]), undefined);
});

test("device-view: 选项、硬件摘要与失败提示", () => {
  const winSeg = getAccelSegmentedOptions("zh-CN", "windows/amd64");
  assert.deepEqual(winSeg.map((o) => o.value), ["auto", "cuda", "cpu"]);
  const macSeg = getAccelSegmentedOptions("zh-CN", "darwin/arm64");
  assert.deepEqual(macSeg.map((o) => o.value), ["auto", "metal", "cpu"]);
  assert.ok(getBackendOptions("zh-CN", "windows/amd64").some((o) => o.value === "cuda"));

  const dev = makeDevice();
  assert.match(formatGpuSummaryLine(dev, "zh-CN"), /RTX 3070/);
  assert.match(formatGpuSummaryLine(dev, "zh-CN"), /621\.47/);
  assert.equal(formatCpuMemoryLine(dev, "zh-CN"), "24 核 · 63.75 GiB");
  assert.match(formatSystemNotesLine(dev, "zh-CN") || "", /vcruntime140/);
  assert.equal(formatGpuSummaryLine(makeDevice({ gpu_details: [], gpus: [] }), "zh-CN"), "未检测到独立显卡");

  const failOp: OperationItem = {
    id: "eng-1",
    kind: "install",
    asset_kind: "engine",
    state: "failed",
    progress: 0,
    total: 0,
    step: "downloading",
    error: "network_error:timeout",
    trace_id: "t1",
    updated_at: "2026-12-26T00:00:00Z",
  };
  const fv = runtimeFailureView(failOp, { engine: "", backend: "cuda" }, "zh-CN");
  assert.equal(fv?.canFallbackCpu, true);
  assert.equal(runtimeFailureView(failOp, { engine: "", backend: "cpu" }, "zh-CN")?.canFallbackCpu, false);
});
