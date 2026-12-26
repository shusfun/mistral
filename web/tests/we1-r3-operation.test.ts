import { test } from "node:test";
import assert from "node:assert/strict";
import { formatOperationProgress } from "../src/operation-labels";
import {
  resolvePreviewTheme,
  themeToggleLabel,
} from "../src/components/operation-progress/preview-theme";
import type { OperationItem } from "../src/types";

function makeOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "op-we1-r3",
    kind: "update",
    state: "running",
    progress: 0,
    total: 0,
    step: "downloading",
    trace_id: "trace-we1-r3",
    updated_at: "2026-12-27T00:00:00.000Z",
    ...overrides,
  };
}

test("we1-r3: 排队态副行不含重复的「排队中」/ Queued", () => {
  const queued = makeOp({ kind: "prepare", state: "running", step: "queued", progress: 0, total: 0 });

  const zh = formatOperationProgress(queued, "zh-CN");
  assert.equal(zh.stepLabel.includes("排队中"), false, `zh stepLabel 不应含「排队中」: ${zh.stepLabel}`);
  assert.equal(zh.progressText.includes("排队中"), false, `zh progressText 不应含「排队中」: ${zh.progressText}`);
  assert.equal(zh.percentLabel, "");
  assert.equal(zh.unknownHint, "");

  const en = formatOperationProgress(queued, "en");
  assert.equal(/queued/i.test(en.stepLabel), false, `en stepLabel 不应含 Queued: ${en.stepLabel}`);
  assert.equal(en.percentLabel, "");
  assert.equal(en.unknownHint, "");
});

test("we1-r3: 确定进度副行不含 %，百分比通过 percentLabel 单独返回", () => {
  const bytesOp = makeOp({
    kind: "update",
    state: "running",
    step: "downloading",
    progress: 42 * 1024 * 1024,
    total: 100 * 1024 * 1024,
  });
  const b = formatOperationProgress(bytesOp, "zh-CN");
  assert.equal(b.indeterminate, false);
  assert.equal(b.percent, 42);
  assert.equal(b.percentLabel, "42%");
  assert.equal(b.progressText.includes("%"), false, `bytes progressText 不应含 %: ${b.progressText}`);
  assert.equal(b.unknownHint, "");

  const filesOp = makeOp({
    kind: "import",
    state: "running",
    step: "importing",
    progress: 2,
    total: 5,
  });
  const f = formatOperationProgress(filesOp, "zh-CN");
  assert.equal(f.percent, 40);
  assert.equal(f.percentLabel, "40%");
  assert.equal(f.progressText.includes("%"), false, `files progressText 不应含 %: ${f.progressText}`);
  assert.equal(f.unknownHint, "");

  const batchOp = makeOp({
    kind: "glossary_curate",
    state: "running",
    step: "curating",
    progress: 1,
    total: 2,
  });
  const g = formatOperationProgress(batchOp, "en");
  assert.equal(g.percent, 50);
  assert.equal(g.percentLabel, "50%");
  assert.equal(g.progressText.includes("%"), false, `batch progressText 不应含 %: ${g.progressText}`);
});

test("we1-r3: 不确定进度（非排队）始终返回「进度未知」提示字段", () => {
  const withProgress = makeOp({
    kind: "ocr_install",
    state: "running",
    step: "extracting",
    progress: 18 * 1024 * 1024,
    total: 0,
  });
  const zh1 = formatOperationProgress(withProgress, "zh-CN");
  assert.equal(zh1.indeterminate, true);
  assert.equal(zh1.percentLabel, "");
  assert.equal(zh1.unknownHint, "进度未知");
  assert.equal(zh1.unknownHint.includes("进行中"), false, "unknownHint 不应重复「进行中」");

  const emptyProgress = makeOp({
    kind: "prepare",
    state: "running",
    step: "some_future_backend_step",
    progress: 0,
    total: 0,
  });
  const zh2 = formatOperationProgress(emptyProgress, "zh-CN");
  assert.equal(zh2.indeterminate, true);
  assert.equal(zh2.unknownHint, "进度未知");

  const en2 = formatOperationProgress(emptyProgress, "en");
  assert.equal(en2.unknownHint, "Progress unknown");
});

test("we1-r3: 预览页主题切换文案与初始主题解析", () => {
  assert.equal(themeToggleLabel("dark"), "切换到浅色");
  assert.equal(themeToggleLabel("light"), "切换到深色");

  assert.equal(resolvePreviewTheme({ search: "?theme=dark", datasetTheme: "light", prefersDark: false }), "dark");
  assert.equal(resolvePreviewTheme({ search: "?theme=light", datasetTheme: "dark", prefersDark: true }), "light");
  assert.equal(resolvePreviewTheme({ search: "?view=op-preview", datasetTheme: "dark", prefersDark: false }), "dark");
  assert.equal(resolvePreviewTheme({ search: "?view=op-preview", datasetTheme: "light", prefersDark: true }), "light");
  assert.equal(resolvePreviewTheme({ search: "?view=op-preview", prefersDark: true }), "dark");
  assert.equal(resolvePreviewTheme({ search: "?view=op-preview", prefersDark: false }), "light");
});
