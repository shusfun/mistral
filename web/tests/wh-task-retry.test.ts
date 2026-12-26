import assert from "node:assert/strict";
import { test } from "node:test";
import { ERROR_DICTIONARY } from "@shared/design-system/errors";
import { canRetryOperation } from "../src/long-task";
import { runtimeFailureView } from "../src/pages/local-models/device-view";
import { formatTaskBackend, formatTaskSummary } from "../src/pages/tasks/tasks-view";
import type { OperationItem, StatusResponse } from "../src/types";

function makeOp(overrides: Partial<OperationItem>): OperationItem {
  return {
    id: "op-wh-e3",
    kind: "install",
    state: "failed",
    progress: 0,
    total: 0,
    step: "",
    trace_id: "trace-wh",
    updated_at: "2026-12-27T00:00:00Z",
    ...overrides,
  };
}

test("WH-E3 #9: ERROR_DICTIONARY 里文案含「重试不会成功」的错误码均不可重试", () => {
  const nonRetryableCodes = Object.entries(ERROR_DICTIONARY)
    .filter(([, entry]) => entry.zh.includes("重试不会成功"))
    .map(([code]) => code);

  assert.ok(
    nonRetryableCodes.length > 0,
    "应至少在 ERROR_DICTIONARY 中找到一个含「重试不会成功」的错误码",
  );

  for (const code of nonRetryableCodes) {
    assert.equal(
      canRetryOperation(makeOp({ kind: "install", asset_kind: "engine", error: code })),
      false,
      `install + ${code} 不应出现重试`,
    );
    assert.equal(
      canRetryOperation(makeOp({ kind: "ocr_install", error: code })),
      false,
      `ocr_install + ${code} 不应出现重试`,
    );
  }
});

test("WH-E3 #9: ocr_install 失败文案不得出现「CPU」，应引导换镜像或查看日志", () => {
  for (const code of ["supplement_repository_required", "engine_exited"]) {
    const zh = formatTaskSummary(makeOp({ kind: "ocr_install", error: code }), "zh-CN");
    assert.equal(/CPU/i.test(zh), false, `ocr_install(${code}) 中文文案不应出现 CPU：${zh}`);
    assert.ok(
      zh.includes("镜像") && zh.includes("日志"),
      `ocr_install(${code}) 中文文案应提及镜像与日志：${zh}`,
    );

    const en = formatTaskSummary(makeOp({ kind: "ocr_install", error: code }), "en");
    assert.equal(/CPU/i.test(en), false, `ocr_install(${code}) EN copy must not mention CPU: ${en}`);
    assert.ok(
      /mirror/i.test(en) && /log/i.test(en),
      `ocr_install(${code}) EN copy should mention mirror and logs: ${en}`,
    );
  }

  const fv = runtimeFailureView(
    makeOp({ kind: "ocr_install", error: "supplement_repository_required" }),
    { engine: "", backend: "cuda" } as StatusResponse["settings"],
    "zh-CN",
  );
  assert.ok(fv);
  assert.equal(fv.canFallbackCpu, false);
  assert.equal(/CPU/i.test(fv.reason), false, `runtimeFailureView(ocr_install) 不应出现 CPU：${fv.reason}`);
  assert.equal(/CPU/i.test(fv.primaryLabel), false, `primaryLabel 不应出现 CPU：${fv.primaryLabel}`);
});

test("WH-E3 #9: 任务 backend 展示使用 humanizeBackend，不再从 asset_id 猜 CPU", () => {
  assert.equal(formatTaskBackend(makeOp({ backend: "cuda" }), "zh-CN"), "CUDA");
  assert.equal(formatTaskBackend(makeOp({ backend: "cpu" }), "zh-CN"), "CPU");
  assert.equal(formatTaskBackend(makeOp({ backend: "metal" }), "zh-CN"), "Metal");
  assert.equal(formatTaskBackend(makeOp({ backend: undefined, asset_id: "mistralrs-cpu" }), "zh-CN"), "未知");
  assert.equal(formatTaskBackend(makeOp({ backend: "" }), "en"), "Unknown");

  // runtimeFailureView 不再从 asset_id 猜 CPU
  const guessed = runtimeFailureView(
    makeOp({ asset_kind: "engine", asset_id: "llama-cpp-cpu-win-x64", backend: undefined }),
    { engine: "", backend: "cuda" } as StatusResponse["settings"],
    "zh-CN",
  );
  assert.ok(guessed);
  assert.equal(guessed.canFallbackCpu, true, "未传 op.backend 且 settings.backend=cuda 时不应从 asset_id 猜 CPU");

  const explicitCpu = runtimeFailureView(
    makeOp({ asset_kind: "engine", asset_id: "llama-cpp-cuda-win-x64", backend: "cpu" }),
    { engine: "", backend: "cuda" } as StatusResponse["settings"],
    "zh-CN",
  );
  assert.ok(explicitCpu);
  assert.equal(explicitCpu.canFallbackCpu, false, "显式 op.backend=cpu 时不能回退 CPU");
});
