import assert from "node:assert/strict";
import test from "node:test";
import { resolveError } from "@shared/design-system/errors";
import { formatBytes } from "@shared/design-system/format";
import "../src/manager-errors";
import {
  formatOcrSizeLabel,
  hasDetectedGpu,
  isNoAvailableSourceError,
  pickPrimaryNoSourceAction,
} from "../src/translate-input";

test("V7: install_engine_and_model_first 文案不依赖具体按钮「保存并立即启动」", () => {
  const zh = resolveError("install_engine_and_model_first", "zh-CN").message;
  const en = resolveError("install_engine_and_model_first", "en").message;
  assert.ok(!zh.includes("保存并立即启动"), `中文文案不应含「保存并立即启动」: ${zh}`);
  assert.ok(!en.includes("Deploy & Start"), `英文文案不应含「Deploy & Start」: ${en}`);
  assert.ok(zh.includes("本地") && zh.includes("云端"), `中文文案应说明本地与云端选项: ${zh}`);
});

test("V7: pickPrimaryNoSourceAction 与 hasDetectedGpu 主按钮选择规则", () => {
  assert.equal(
    hasDetectedGpu({ cuda: true, metal: false, gpus: [], gpu_details: [] }),
    true,
  );
  assert.equal(
    pickPrimaryNoSourceAction({ cuda: true, metal: false, gpus: [], gpu_details: [] }),
    "models",
  );
  assert.equal(
    pickPrimaryNoSourceAction({ cuda: false, metal: true, gpus: [], gpu_details: [] }),
    "models",
  );
  assert.equal(
    pickPrimaryNoSourceAction({
      cuda: false,
      metal: false,
      gpus: [],
      gpu_details: [{ name: "RTX 3070", driver: "621.47", total_bytes: 8, available_bytes: 6 }],
    }),
    "models",
  );
  assert.equal(
    pickPrimaryNoSourceAction({
      cuda: false,
      metal: false,
      gpus: ["NVIDIA GeForce RTX 3070"],
      gpu_details: [],
    }),
    "models",
  );
  assert.equal(
    pickPrimaryNoSourceAction({ cuda: false, metal: false, gpus: [], gpu_details: [] }, "cuda"),
    "channels",
  );
  assert.equal(pickPrimaryNoSourceAction(null, "cpu"), "channels");
  assert.equal(pickPrimaryNoSourceAction(null, "auto"), "channels");
  assert.equal(pickPrimaryNoSourceAction(null, ""), "channels");
  assert.equal(pickPrimaryNoSourceAction(null, "cuda"), "models");
  assert.equal(pickPrimaryNoSourceAction(undefined, "metal"), "models");
});

test("V7: isNoAvailableSourceError 识别全部无可用来源错误码", () => {
  for (const code of [
    "install_engine_and_model_first",
    "engine_missing",
    "model_not_installed",
    "no_available_route",
    "local_route_disabled",
    "cloud_not_configured",
  ]) {
    assert.equal(isNoAvailableSourceError(code), true, `应识别为无可用来源错误: ${code}`);
    assert.equal(isNoAvailableSourceError(`  ${code.toUpperCase()}  `), true);
  }
  for (const code of [
    "cloud_rate_limited",
    "cloud_upstream_forbidden",
    "cloud_auth_rejected",
    "cancelled",
    "",
    null,
    undefined,
  ]) {
    assert.equal(isNoAvailableSourceError(code), false, `不应识别为无可用来源错误: ${code}`);
  }
});

test("V7: formatOcrSizeLabel 区分精确值、估算值（整数 MiB）与未知", () => {
  const mib = 1024 * 1024;
  const exactBytes = Math.round(137.06 * mib);

  // 精确值：不带「约」/「~」，保留 formatBytes 格式
  assert.equal(
    formatOcrSizeLabel(exactBytes, "zh-CN", formatBytes, { estimated: false }),
    "137.1 MiB",
  );
  assert.equal(
    formatOcrSizeLabel(exactBytes, "en", formatBytes, { estimated: false }),
    "137.1 MiB",
  );

  // 估算值：带「约」/「~」，取整到整数 MiB
  assert.equal(
    formatOcrSizeLabel(137 * mib, "zh-CN", formatBytes, { estimated: true }),
    "约 137 MiB",
  );
  assert.equal(
    formatOcrSizeLabel(137 * mib, "en", formatBytes, { estimated: true }),
    "~137 MiB",
  );
  assert.equal(
    formatOcrSizeLabel(exactBytes, "zh-CN", formatBytes, { estimated: true }),
    "约 137 MiB",
  );
  assert.equal(
    formatOcrSizeLabel(Math.round(137.6 * mib), "zh-CN", formatBytes, { estimated: true }),
    "约 138 MiB",
  );
  // 默认视作估算值
  assert.equal(formatOcrSizeLabel(138 * mib, "zh-CN", formatBytes), "约 138 MiB");

  // 未知：显示「大小未知」，不显示 0
  for (const bad of [0, -1, -100, null, undefined, NaN, Infinity]) {
    assert.equal(formatOcrSizeLabel(bad, "zh-CN", formatBytes), "大小未知");
    assert.equal(formatOcrSizeLabel(bad, "en", formatBytes), "size unknown");
    assert.equal(
      formatOcrSizeLabel(bad, "zh-CN", formatBytes, { estimated: false }),
      "大小未知",
    );
  }
});
