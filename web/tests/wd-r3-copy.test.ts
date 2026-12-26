import assert from "node:assert/strict";
import { test } from "node:test";
import { formatTaskTitle } from "../src/pages/tasks/tasks-view";
import type { OperationItem } from "../src/types";

const op = (o: Partial<OperationItem>) => ({ kind: "prepare", asset_kind: "", asset_id: "", deployment_id: "", ...o }) as OperationItem;

test("WD-R3: 任务标题里来自 deployment_id 的 .gguf 也转人话（截图 tasks-tasks__normal round2）", () => {
  assert.equal(formatTaskTitle(op({ kind: "start", deployment_id: "fixture.gguf" }), "zh-CN").includes(".gguf"), false);
});

test("WD-R3: OCR 安装任务不直出内部资产 id（截图 tasks-tasks__many round2）", () => {
  const t = formatTaskTitle(op({ kind: "ocr_install", asset_id: "rapidocr-ppocrv4" }), "zh-CN");
  assert.equal(t.includes("rapidocr"), false, t);
  assert.equal(t, "安装 OCR 引擎");
});
