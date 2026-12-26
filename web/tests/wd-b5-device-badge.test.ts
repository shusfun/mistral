import { test } from "node:test";
import assert from "node:assert/strict";
import { accelBadge } from "../src/pages/local-models/device-view";
import type { DeviceInfoResponse } from "../src/types";

function makeDevice(overrides: Partial<DeviceInfoResponse> = {}): DeviceInfoResponse {
  return {
    os: "windows",
    arch: "amd64",
    cpu: true,
    metal: false,
    cuda: false,
    cpu_cores: 24,
    memory: "64 GiB",
    gpus: [],
    ...overrides,
  };
}

test("B5 accelBadge: deviceInfo 为空时按检测状态显示检测中…或未知，不再误标 CPU", () => {
  const detectingZh = accelBadge(null, "detecting", "zh-CN");
  assert.equal(detectingZh.label, "检测中…");
  assert.equal(detectingZh.state, "active");

  const detectingEn = accelBadge(null, "detecting", "en");
  assert.equal(detectingEn.label, "Detecting…");
  assert.equal(detectingEn.state, "active");

  const failedZh = accelBadge(null, "failed", "zh-CN");
  assert.equal(failedZh.label, "未知");
  assert.equal(failedZh.state, "unknown");

  const failedEn = accelBadge(null, "failed", "en");
  assert.equal(failedEn.label, "Unknown");
  assert.equal(failedEn.state, "unknown");

  // 即使 detectState 仍为 ready，只要 deviceInfo 为空也不能猜成 CPU
  const nullReady = accelBadge(null, "ready", "zh-CN");
  assert.equal(nullReady.label, "未知");
  assert.equal(nullReady.state, "unknown");
});

test("B5 accelBadge: 正常识别 CUDA / Metal / 仅 CPU", () => {
  const cuda = accelBadge(makeDevice({ cuda: true }), "ready", "zh-CN");
  assert.equal(cuda.label, "CUDA");
  assert.equal(cuda.state, "ok");

  const metal = accelBadge(makeDevice({ os: "darwin", arch: "arm64", metal: true }), "ready", "zh-CN");
  assert.equal(metal.label, "Metal");
  assert.equal(metal.state, "ok");

  const cpuOnlyZh = accelBadge(makeDevice({ cuda: false, metal: false }), "ready", "zh-CN");
  assert.equal(cpuOnlyZh.label, "仅 CPU");
  assert.equal(cpuOnlyZh.state, "off");

  const cpuOnlyEn = accelBadge(makeDevice({ cuda: false, metal: false }), "ready", "en");
  assert.equal(cpuOnlyEn.label, "CPU only");
  assert.equal(cpuOnlyEn.state, "off");
});
