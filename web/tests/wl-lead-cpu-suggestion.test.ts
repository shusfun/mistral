// WL 管家复现（真机截图 local-models__runtime / overview__degraded）：
// 用户已选「仅 CPU」、当前实际也是 CPU，运行时失败条仍建议「改用 CPU 版本安装」；
// 总览本地行用词典 engine_exited「可改用 CPU，或在「…」里查看日志」，同样自相矛盾且「…」不存在。
import assert from "node:assert/strict";
import test from "node:test";
import { resolveError } from "@shared/design-system/errors";
import { runtimeFailureView } from "../src/pages/local-models/device-view";
import type { OperationItem } from "../src/types";

const failedCudaInstall = {
  id: "op1",
  kind: "install",
  state: "failed",
  backend: "cuda",
  error: "supplement_repository_required",
  asset_id: "engine-cuda",
} as unknown as OperationItem;

test("WL-lead: 已选仅 CPU 时运行时失败条不建议改用 CPU，文案也不再提 CPU", () => {
  const view = runtimeFailureView(
    failedCudaInstall,
    { backend: "cpu", selected_backend: "cpu", engine: "C:/x/mistralrs.exe" } as never,
    "zh-CN",
  );
  assert.ok(view);
  assert.equal(view!.canFallbackCpu, false);
  assert.doesNotMatch(view!.reason, /CPU/);
  assert.notEqual(view!.primaryLabel, "改用 CPU 版本安装");
});

test("WL-lead: 未选 CPU（自动解析为 CUDA）时仍建议改用 CPU", () => {
  const view = runtimeFailureView(
    failedCudaInstall,
    { backend: "auto", selected_backend: "cuda", engine: "" } as never,
    "zh-CN",
  );
  assert.equal(view!.canFallbackCpu, true);
  assert.equal(view!.primaryLabel, "改用 CPU 版本安装");
});

test("WL-lead: engine_exited 词典文案不提 CPU、不提不存在的「…」", () => {
  for (const lang of ["zh-CN", "en"] as const) {
    const msg = resolveError("engine_exited", lang).message;
    assert.doesNotMatch(msg, /CPU|「…」/, `${lang}: ${msg}`);
  }
});
