import { test } from "node:test";
import assert from "node:assert/strict";
import {
  actualBackendLabel,
  runtimeFailureView,
} from "../src/pages/local-models/device-view";
import { QUANT_MAP, humanizeModelName } from "../src/model-names";
import { formatInstanceSubtitle } from "../src/pages/local-models/instances-view";
import type { DeviceInfoResponse, OperationItem } from "../src/types";

const GIB = 1024 * 1024 * 1024;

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
    gpus: ["NVIDIA GeForce RTX 3070"],
    ...overrides,
  };
}

function makeFailOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "eng-op-1",
    kind: "install",
    asset_kind: "engine",
    asset_id: "llama-cpp-cuda-win-x64",
    state: "failed",
    progress: 0,
    total: 0,
    step: "downloading",
    error: "network_error:timeout",
    trace_id: "t1",
    updated_at: "2026-12-26T00:00:00Z",
    ...overrides,
  };
}

test("WD-R1 #2 actualBackendLabel: 覆盖具体后端、自动推断、检测中、检测失败", () => {
  const cudaDev = makeDevice({ cuda: true, metal: false });
  const metalDev = makeDevice({ os: "darwin", arch: "arm64", cuda: false, metal: true });
  const cpuDev = makeDevice({ cuda: false, metal: false });

  // 1. 具体后端（cuda / metal / cpu）
  assert.equal(actualBackendLabel("auto", "cuda", cudaDev, "ready", "zh-CN"), "CUDA");
  assert.equal(actualBackendLabel("auto", "metal", metalDev, "ready", "zh-CN"), "Metal");
  assert.equal(actualBackendLabel("auto", "cpu", cudaDev, "ready", "zh-CN"), "仅 CPU");
  assert.equal(actualBackendLabel("auto", "cpu", cudaDev, "ready", "en"), "CPU only");

  // 2. selected 为空或 auto 时按硬件推断（CUDA / Metal / 仅 CPU）
  assert.equal(actualBackendLabel("auto", "auto", cudaDev, "ready", "zh-CN"), "自动（将使用 CUDA）");
  assert.equal(actualBackendLabel("auto", "", cudaDev, "ready", "zh-CN"), "自动（将使用 CUDA）");
  assert.equal(actualBackendLabel("auto", "auto", metalDev, "ready", "zh-CN"), "自动（将使用 Metal）");
  assert.equal(actualBackendLabel("auto", "auto", cpuDev, "ready", "zh-CN"), "自动（将使用仅 CPU）");
  assert.equal(actualBackendLabel("auto", "", cpuDev, "ready", "zh-CN"), "自动（将使用仅 CPU）");

  // 3. 检测中
  assert.equal(actualBackendLabel("auto", "auto", null, "detecting", "zh-CN"), "自动（检测中…）");
  assert.equal(actualBackendLabel("auto", "", null, "detecting", "zh-CN"), "自动（检测中…）");

  // 4. 检测失败 / deviceInfo 为空
  assert.equal(actualBackendLabel("auto", "auto", null, "failed", "zh-CN"), "自动（未知）");
  assert.equal(actualBackendLabel("auto", "auto", null, "ready", "zh-CN"), "自动（未知）");

  // 5. 负向：任何输入组合在中文下都不返回含 auto 字样的文案
  const settingsList = [undefined, null, "", "auto", "AUTO", "cuda", "metal", "cpu", "auto-custom"];
  const selectedList = [undefined, null, "", "auto", "AUTO", "cuda", "metal", "cpu", "vulkan", "auto-x"];
  const devices: (DeviceInfoResponse | null)[] = [null, cudaDev, metalDev, cpuDev];
  const states: ("detecting" | "ready" | "failed")[] = ["detecting", "ready", "failed"];
  for (const s of settingsList) {
    for (const sel of selectedList) {
      for (const d of devices) {
        for (const st of states) {
          const text = actualBackendLabel(s, sel, d, st, "zh-CN");
          assert.doesNotMatch(
            text,
            /auto/i,
            `actualBackendLabel(${String(s)}, ${String(sel)}, ${d ? "dev" : "null"}, ${st}) leaked auto: ${text}`,
          );
        }
      }
    }
  }
});

test("WD-R1 #3 runtimeFailureView: 区分已装/未装影响文案与 CPU 回退/重试", () => {
  // 非 failed/interrupted 返回 null
  assert.equal(runtimeFailureView(undefined, { engine: "", backend: "cuda" }, "zh-CN"), null);
  assert.equal(
    runtimeFailureView(makeFailOp({ state: "running" }), { engine: "", backend: "cuda" }, "zh-CN"),
    null,
  );

  // 未装 + 非 CPU 失败 → 改用 CPU 版本安装，影响提示未装前无法启动
  const freshFail = runtimeFailureView(
    makeFailOp({ asset_id: "llama-cpp-cuda-win-x64" }),
    { engine: "", engine_version: "", backend: "cuda" },
    "zh-CN",
  );
  assert.ok(freshFail);
  assert.equal(freshFail.canFallbackCpu, true);
  assert.equal(freshFail.primaryAction, "fallback-cpu");
  assert.equal(freshFail.primaryLabel, "改用 CPU 版本安装");
  assert.equal(freshFail.assetId, "llama-cpp-cuda-win-x64");
  assert.equal(freshFail.impact, "未安装运行时前无法启动本地模型");

  // WH-E3 #9：不再从 asset_id 猜后端，改为读 op.backend。
  // WL 条目 4 规则变更：用户当前已选 CPU（settings.backend=cpu）时不再建议「改用 CPU 版本安装」。
  const updateFail = runtimeFailureView(
    makeFailOp({ asset_id: "llama-cpp-cuda-win-x64", backend: "cuda" }),
    { engine: "llama-server.exe", engine_version: "1.2.3", backend: "cpu" },
    "zh-CN",
  );
  assert.ok(updateFail);
  assert.equal(updateFail.canFallbackCpu, false);
  assert.notEqual(updateFail.primaryLabel, "改用 CPU 版本安装");
  assert.equal(updateFail.impact, "更新失败，当前版本 v1.2.3 仍可继续使用");

  // 已装且版本号已带 v 前缀，不能拼成 vv1.2.3
  const updateFailV = runtimeFailureView(
    makeFailOp({ asset_id: "llama-cpp-cuda-win-x64" }),
    { engine: "llama-server.exe", engine_version: "v2.0.0", backend: "auto" },
    "zh-CN",
  );
  assert.equal(updateFailV?.impact, "更新失败，当前版本 v2.0.0 仍可继续使用");

  // 已装但 engine_version 为空
  const updateFailNoVer = runtimeFailureView(
    makeFailOp({ asset_id: "llama-cpp-cuda-win-x64" }),
    { engine: "llama-server.exe", backend: "auto" },
    "zh-CN",
  );
  assert.equal(updateFailNoVer?.impact, "更新失败，当前已安装版本仍可继续使用");

  // WH-E3 #9 业务规则变更：不再从 asset_id 猜 CPU，改为读取 op.backend
  const cpuBackendFail = runtimeFailureView(
    makeFailOp({ asset_id: "llama-cpp-cpu-win-x64", backend: "cpu" }),
    { engine: "", backend: "auto" },
    "zh-CN",
  );
  assert.ok(cpuBackendFail);
  assert.equal(cpuBackendFail.canFallbackCpu, false);
  assert.equal(cpuBackendFail.primaryAction, "retry");
  assert.equal(cpuBackendFail.primaryLabel, "重试");

  // 已是 CPU 失败（无 asset_id，回退看 settings.backend）→ 直达「重试」
  const cpuSettingFail = runtimeFailureView(
    makeFailOp({ asset_id: "" }),
    { engine: "", backend: "cpu" },
    "zh-CN",
  );
  assert.ok(cpuSettingFail);
  assert.equal(cpuSettingFail.canFallbackCpu, false);
  assert.equal(cpuSettingFail.primaryLabel, "重试");
});

test("WD-R1 #4 model-names: 迁移 QUANT_MAP 与 humanizeModelName，并去掉 .gguf 扩展名", () => {
  assert.ok(Array.isArray(QUANT_MAP) && QUANT_MAP.length > 0);
  assert.equal(humanizeModelName("fixture.gguf", "zh-CN"), "fixture");
  assert.equal(humanizeModelName("fixture.GGUF", "zh-CN"), "fixture");
  assert.equal(
    humanizeModelName("HY-MT1.5-1.8B-Q4_K_M.gguf", "zh-CN"),
    "HY-MT1.5-1.8B（4 位量化）",
  );
  assert.equal(
    humanizeModelName("HY-MT1.5-1.8B-Q4_K_M.gguf", "en"),
    "HY-MT1.5-1.8B (4-bit)",
  );
  assert.equal(humanizeModelName("", "zh-CN"), "未知模型");
  assert.equal(humanizeModelName(null, "zh-CN"), "未知模型");
  assert.equal(humanizeModelName(undefined, "zh-CN"), "未知模型");
  assert.equal(humanizeModelName(".gguf", "zh-CN"), "未知模型");
  assert.equal(humanizeModelName("", "en"), "Unknown model");
  assert.equal(humanizeModelName("custom-weights.bin", "zh-CN"), "custom-weights.bin");

  // 实例副标题不应直出 .gguf
  const subtitle = formatInstanceSubtitle(
    {
      model: "fixture.gguf",
      backend: "cpu",
      status: {
        state: "stopped",
        backend: "cpu",
        model: "fixture.gguf",
        revision: "r1",
        updated_at: "2026-12-26T00:00:00Z",
        active: 0,
        requests: 0,
      },
    },
    "zh-CN",
  );
  assert.equal(subtitle, "fixture · CPU");
});
