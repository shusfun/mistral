import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveError } from "@shared/design-system/errors";
import type {
  DeploymentView,
  DeviceInfoResponse,
  OperationItem,
  RuntimeState,
} from "../src/types";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, "..");
const INSTANCES_TAB_PATH = path.join(WEB_ROOT, "src", "pages", "local-models", "InstancesTab.tsx");
const MODELS_TAB_PATH = path.join(WEB_ROOT, "src", "pages", "local-models", "ModelsTab.tsx");

function makeDevice(overrides: Partial<DeviceInfoResponse> = {}): DeviceInfoResponse {
  return {
    os: "windows",
    arch: "amd64",
    cpu: true,
    metal: false,
    cuda: true,
    vc_runtime: true,
    cpu_cores: 16,
    memory: "32 GiB",
    gpus: ["NVIDIA GeForce RTX 4070"],
    ...overrides,
  };
}

function makeStatus(overrides: Partial<RuntimeState> = {}): RuntimeState {
  return {
    state: "failed",
    backend: "cuda",
    model: "HY-MT1.5-1.8B-Q4_K_M.gguf",
    revision: "r1",
    updated_at: "2026-12-27T00:00:00Z",
    active: 0,
    requests: 0,
    ...overrides,
  };
}

function makeFailOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "eng-fail-1",
    kind: "install",
    asset_kind: "engine",
    asset_id: "mistralrs-cuda-win-x64",
    state: "failed",
    progress: 0,
    total: 0,
    step: "downloading",
    error: "network_error:timeout",
    trace_id: "t-e3",
    updated_at: "2026-12-27T00:00:00Z",
    ...overrides,
  };
}

test("WL-E3 ①: vc_runtime=true + engine_start_failed 文案不含运行库且动作含 open-logs", async () => {
  const mod = (await import("../src/pages/local-models/instances-view")) as {
    describeInstanceFailure?: (
      status: Pick<RuntimeState, "error" | "backend" | "last_failure">,
      lang?: string | null,
      opts?: { deviceInfo?: DeviceInfoResponse | null; backend?: string | null },
    ) => {
      message: string;
      category?: string;
      actions: { kind: string; label: string; route?: string; subPath?: string }[];
      allowFallbackCpu: boolean;
      allowRetry: boolean;
    } | null;
  };
  assert.equal(typeof mod.describeInstanceFailure, "function", "应导出 describeInstanceFailure");

  const desc = mod.describeInstanceFailure!(
    makeStatus({
      error: "engine_start_failed",
      last_failure: {
        code: "engine_start_failed",
        category: "engine_start_failed",
        summary: "引擎进程启动失败，可在运行日志查看原因。",
        time: "2026-12-27T00:00:00Z",
      },
    }),
    "zh-CN",
    { deviceInfo: makeDevice({ vc_runtime: true }) },
  );
  assert.ok(desc);
  assert.doesNotMatch(desc.message, /运行库/);
  assert.match(desc.message, /运行日志/);
  assert.ok(
    desc.actions.some(
      (a) => a.kind === "open-logs" && a.route === "tasks" && a.subPath === "logs/engine",
    ),
    `应含 open-logs 动作（tasks / logs/engine），实际: ${JSON.stringify(desc.actions)}`,
  );

  // 即使无 last_failure，错误码字典也不得无条件猜运行库
  assert.doesNotMatch(resolveError("engine_start_failed", "zh-CN").message, /运行库/);

  // vc_runtime=false 时仍可提示缺失运行库
  const missingVc = mod.describeInstanceFailure!(
    makeStatus({
      error: "engine_start_failed",
      last_failure: {
        code: "engine_start_failed",
        category: "engine_start_failed",
        time: "2026-12-27T00:00:00Z",
      },
    }),
    "zh-CN",
    { deviceInfo: makeDevice({ vc_runtime: false }) },
  );
  assert.ok(missingVc);
  assert.match(missingVc.message, /运行库/);
  assert.ok(missingVc.actions.some((a) => a.kind === "open-logs"));
});

test("WL-E3 ②: category 优先映射（out_of_memory 显存文案及优先级）", async () => {
  const mod = (await import("../src/pages/local-models/instances-view")) as {
    describeInstanceFailure?: (
      status: Pick<RuntimeState, "error" | "backend" | "last_failure">,
      lang?: string | null,
      opts?: { deviceInfo?: DeviceInfoResponse | null; backend?: string | null },
    ) => {
      message: string;
      category?: string;
      actions: { kind: string; label: string; route?: string; subPath?: string }[];
      allowFallbackCpu: boolean;
      allowRetry: boolean;
    } | null;
  };
  assert.equal(typeof mod.describeInstanceFailure, "function", "应导出 describeInstanceFailure");

  const oom = mod.describeInstanceFailure!(
    makeStatus({
      error: "engine_exited",
      last_failure: {
        code: "engine_exited",
        category: "out_of_memory",
        summary: "旧摘要",
        time: "2026-12-27T00:00:00Z",
      },
    }),
    "zh-CN",
  );
  assert.ok(oom);
  assert.match(oom.message, /显存/);
  assert.equal(oom.category, "out_of_memory");
  assert.equal(oom.allowFallbackCpu, true);

  // 未知 category 时退回 summary
  const bySummary = mod.describeInstanceFailure!(
    makeStatus({
      error: "engine_exited",
      last_failure: {
        code: "engine_exited",
        category: "custom_unknown_category",
        summary: "自定义摘要说明",
        time: "2026-12-27T00:00:00Z",
      },
    }),
    "zh-CN",
  );
  assert.equal(bySummary?.message, "自定义摘要说明");
});

test("WL-E3 ③: 当前 CPU 后端不含「改用 CPU」且不提供无效重试", async () => {
  const deviceView = (await import("../src/pages/local-models/device-view")) as {
    runtimeFailureView: (
      op: OperationItem | undefined,
      settings: {
        engine?: string | null;
        engine_version?: string | null;
        backend?: string | null;
        selected_backend?: string | null;
      } | null | undefined,
      lang?: string | null,
    ) => {
      canFallbackCpu: boolean;
      retryable: boolean;
      primaryLabel: string;
    } | null;
  };

  // op.backend 为 auto 但实际 selected_backend 已是 cpu
  const autoCpu = deviceView.runtimeFailureView(
    makeFailOp({ backend: "auto", error: "supplement_repository_required" }),
    { engine: "", backend: "auto", selected_backend: "cpu" },
    "zh-CN",
  );
  assert.ok(autoCpu);
  assert.equal(autoCpu.canFallbackCpu, false);
  assert.doesNotMatch(autoCpu.primaryLabel, /改用 CPU/);
  assert.equal(autoCpu.retryable, false);

  // 实例级：backend=auto 但 status.backend=cpu 时不允许改用 CPU
  const instView = (await import("../src/pages/local-models/instances-view")) as {
    describeInstanceFailure?: (
      status: Pick<RuntimeState, "error" | "backend" | "last_failure">,
      lang?: string | null,
      opts?: { deviceInfo?: DeviceInfoResponse | null; backend?: string | null },
    ) => { message: string; allowFallbackCpu: boolean } | null;
  };
  assert.equal(typeof instView.describeInstanceFailure, "function", "应导出 describeInstanceFailure");
  const cpuInst = instView.describeInstanceFailure!(
    makeStatus({
      backend: "cpu",
      error: "engine_exited",
      last_failure: {
        code: "engine_exited",
        category: "engine_exited",
        time: "2026-12-27T00:00:00Z",
      },
    }),
    "zh-CN",
    { backend: "auto" },
  );
  assert.ok(cpuInst);
  assert.equal(cpuInst.allowFallbackCpu, false);
  assert.doesNotMatch(cpuInst.message, /改用 CPU/);
});

test("WL-E3 ④: CUDA 置灰时原因非空（含驱动缺失与 CPU 版运行时冲突）", async () => {
  const deviceView = (await import("../src/pages/local-models/device-view")) as {
    resolveAccelSegmentedOptions?: (
      locale: "zh-CN" | "en-US",
      platformOrOs: string | undefined,
      ctx: {
        deviceInfo: DeviceInfoResponse | null;
        configuredBackend?: string | null;
        selectedBackend?: string | null;
        engine?: string | null;
        saving?: boolean;
      },
    ) => { value: string; label: string; disabled: boolean; reason?: string }[];
  };
  assert.equal(
    typeof deviceView.resolveAccelSegmentedOptions,
    "function",
    "应导出 resolveAccelSegmentedOptions",
  );

  // 无驱动
  const noDriver = deviceView.resolveAccelSegmentedOptions!("zh-CN", "windows/amd64", {
    deviceInfo: makeDevice({ cuda: false, cuda_reason: "nvidia_driver_unavailable" }),
    configuredBackend: "auto",
  });
  const cudaNoDriver = noDriver.find((o) => o.value === "cuda");
  assert.ok(cudaNoDriver);
  assert.equal(cudaNoDriver.disabled, true);
  assert.ok(cudaNoDriver.reason && cudaNoDriver.reason.trim().length > 0);
  assert.match(cudaNoDriver.reason, /NVIDIA/i);

  // 页头显示 CUDA 可用，但当前已安装 CPU 版运行时
  const cpuEngine = deviceView.resolveAccelSegmentedOptions!("zh-CN", "windows/amd64", {
    deviceInfo: makeDevice({ cuda: true }),
    configuredBackend: "auto",
    selectedBackend: "cpu",
    engine: "mistralrs-cpu-win-x64.exe",
  });
  const cudaCpuEngine = cpuEngine.find((o) => o.value === "cuda");
  assert.ok(cudaCpuEngine);
  assert.equal(cudaCpuEngine.disabled, true);
  assert.ok(cudaCpuEngine.reason && cudaCpuEngine.reason.trim().length > 0);
  assert.match(cudaCpuEngine.reason, /CPU/);

  // 正常可用时不置灰
  const okCuda = deviceView.resolveAccelSegmentedOptions!("zh-CN", "windows/amd64", {
    deviceInfo: makeDevice({ cuda: true }),
    configuredBackend: "auto",
    selectedBackend: "cuda",
    engine: "mistralrs-cuda-win-x64.exe",
  });
  assert.equal(okCuda.find((o) => o.value === "cuda")?.disabled, false);

  // 任意置灰项都必须带非空原因
  for (const opt of [...noDriver, ...cpuEngine]) {
    if (opt.disabled) {
      assert.ok(opt.reason && opt.reason.trim().length > 0, `${opt.value} 置灰但缺少原因`);
    }
  }
});

test("WL-E3 ⑤: 缺失端口与占用输出 U+2014，版本缺失显示「已安装 · 版本 —」", async () => {
  const instView = await import("../src/pages/local-models/instances-view");
  const deviceView = await import("../src/pages/local-models/device-view");

  const stoppedDep: DeploymentView = {
    id: "default",
    default: true,
    model: "HY-MT1.5-1.8B-Q4_K_M.gguf",
    backend: "cpu",
    auto_start: true,
    idle_minutes: 30,
    tuning: {},
    fingerprint: "fp-1",
    status: makeStatus({ state: "stopped", backend: "cpu" }),
  };
  const portText = instView.formatInstancePort(stoppedDep, "zh-CN");
  assert.equal(portText.codePointAt(0), 0x2014);
  assert.equal(portText, "—");
  const portCell = instView.formatInstancePortCell(stoppedDep, "zh-CN");
  assert.equal(portCell.text.codePointAt(0), 0x2014);

  const fpText = instView.formatInstanceFootprint(stoppedDep, [], "zh-CN");
  assert.equal(fpText.codePointAt(0), 0x2014);
  const fpCell = instView.formatInstanceFootprintCell(stoppedDep, [], "zh-CN");
  assert.equal(fpCell.text.codePointAt(0), 0x2014);

  const verZh = deviceView.formatRuntimeVersionLabel(
    { engine: "mistralrs.exe", engine_version: "" },
    "zh-CN",
  );
  assert.equal(verZh, "已安装 · 版本 —");
  assert.ok(verZh.endsWith("\u2014"));

  const verEn = deviceView.formatRuntimeVersionLabel(
    { engine: "mistralrs.exe", engine_version: "" },
    "en",
  );
  assert.equal(verEn, "Installed · version —");
});

test("WL-E3 ⑥: 实例报错取消截断类且模型库两表列宽对齐、无多余空格", () => {
  const instancesSrc = fs.readFileSync(INSTANCES_TAB_PATH, "utf8");
  assert.doesNotMatch(instancesSrc, /lm-status-detail/, "应移除会触发 2 行截断的 lm-status-detail");

  const modelsSrc = fs.readFileSync(MODELS_TAB_PATH, "utf8");
  assert.doesNotMatch(modelsSrc, /预计占用\s+\$/, "「预计占用」后不应有多余空格");
  const fixedMatches = modelsSrc.match(/\bfixedLayout\b/g) || [];
  assert.equal(fixedMatches.length, 2, "模型库「已安装」与「推荐下载」两表均应开启 fixedLayout");
  assert.match(modelsSrc, /MODEL_FIT_COL_WIDTH/);
  assert.match(modelsSrc, /MODEL_ACTION_COL_WIDTH/);
});
