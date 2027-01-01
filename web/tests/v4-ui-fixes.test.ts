import { test } from "node:test";
import assert from "node:assert/strict";
import { formatOperationTitle } from "../src/operation-labels";
import type { OperationItem } from "../src/types";

function makeOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "op-1",
    kind: "install",
    state: "failed",
    progress: 0,
    total: 0,
    step: "downloading",
    trace_id: "t-1",
    updated_at: "2026-12-24T01:00:00.000Z",
    ...overrides,
  };
}

test("formatOperationTitle: 运行时安装缺少 asset_id 显示对象名，其余保持现状", () => {
  assert.equal(
    formatOperationTitle(makeOp({ kind: "install", asset_kind: "engine", asset_id: "" }), "zh-CN"),
    "下载与安装 · 推理运行时",
  );
  assert.equal(
    formatOperationTitle(makeOp({ kind: "install", asset_kind: "engine", asset_id: "   " }), "en"),
    "Download & install · Inference runtime",
  );
  assert.equal(
    formatOperationTitle(
      makeOp({ kind: "install", asset_kind: "engine", asset_id: "mistralrs-cuda-x86_64.zip" }),
      "zh-CN",
    ),
    "下载与安装 · mistralrs-cuda-x86_64.zip",
  );
  assert.equal(
    formatOperationTitle(
      makeOp({ kind: "install", asset_kind: "model", asset_id: "HY-MT1.5.gguf" }),
      "zh-CN",
    ),
    "下载与安装 · HY-MT1.5.gguf",
  );
  assert.equal(
    formatOperationTitle(makeOp({ kind: "prepare", deployment_id: "fast-slot" }), "zh-CN"),
    "部署准备与启动 · fast-slot",
  );
  assert.equal(
    formatOperationTitle(makeOp({ kind: "start" }), "zh-CN"),
    "启动实例",
  );
});
