import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { OperationItem } from "../src/types";
import { applyTableQuery, shouldShowControls } from "../src/ui/data-table-model";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, "..");
const REVISIONS_TAB_PATH = path.join(WEB_ROOT, "src", "pages", "glossary", "RevisionsTab.tsx");
const PACKS_TAB_PATH = path.join(WEB_ROOT, "src", "pages", "glossary", "PacksTab.tsx");
const PROTECTED_TERMS_PATH = path.join(
  WEB_ROOT,
  "src",
  "pages",
  "glossary",
  "ProtectedTermsSection.tsx",
);
const TASKS_TAB_PATH = path.join(WEB_ROOT, "src", "pages", "tasks", "TasksTab.tsx");

function makeOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "op-1",
    kind: "install",
    state: "running",
    progress: 0,
    total: 0,
    step: "downloading",
    trace_id: "trace-secret-123",
    updated_at: "2026-12-26T12:00:00.000Z",
    ...overrides,
  };
}

function extractEmptyStateBlock(source: string): string {
  const start = source.indexOf("<EmptyState");
  assert.ok(start >= 0, "expected <EmptyState> block");
  const end = source.indexOf("</EmptyState>", start);
  assert.ok(end > start, "expected closing </EmptyState>");
  return source.slice(start, end);
}

test("WD-R2 #0: model-names.ts exports humanizeModelName stripping .gguf and formatting quant bits", async () => {
  const mod = (await import("../src/model-names")) as {
    humanizeModelName: (rawId: string | undefined | null, lang?: string | null) => string;
  };
  assert.equal(mod.humanizeModelName("HY-MT1.5-1.8B-Q4_K_M.gguf", "zh-CN"), "HY-MT1.5-1.8B（4 位量化）");
  assert.equal(mod.humanizeModelName("HY-MT1.5-1.8B-Q4_K_M.gguf", "en"), "HY-MT1.5-1.8B (4-bit)");
  assert.equal(mod.humanizeModelName("fixture.gguf", "zh-CN"), "fixture");
  assert.equal(mod.humanizeModelName("fixture.GGUF", "en"), "fixture");
  assert.equal(mod.humanizeModelName("", "zh-CN"), "未知模型");
  assert.equal(mod.humanizeModelName(null, "en"), "Unknown model");
  assert.equal(mod.humanizeModelName(undefined, "zh-CN"), "未知模型");
});

test("WD-R2 #1: RevisionsTab and PacksTab empty-state buttons use secondary variant", () => {
  for (const [name, filePath] of [
    ["RevisionsTab.tsx", REVISIONS_TAB_PATH],
    ["PacksTab.tsx", PACKS_TAB_PATH],
  ] as const) {
    const src = fs.readFileSync(filePath, "utf8");
    const emptyBlock = extractEmptyStateBlock(src);
    assert.doesNotMatch(
      emptyBlock,
      /variant\s*=\s*["']primary["']/,
      `${name} empty state must not use a second primary button`,
    );
    assert.match(
      emptyBlock,
      /variant\s*=\s*["']secondary["']/,
      `${name} empty state button should use variant="secondary"`,
    );
  }
});

test("WD-R2 #2: ProtectedTermsSection hides internal field names and provides reload action", () => {
  const src = fs.readFileSync(PROTECTED_TERMS_PATH, "utf8");
  const withoutComments = src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  // 去掉 API 请求体键名 protected_terms: 之后，组件实现里不应再出现 protected_terms
  const withoutApiPayload = withoutComments.replace(/\bprotected_terms\s*:/g, "");
  assert.doesNotMatch(
    withoutApiPayload,
    /protected_terms/,
    "ProtectedTermsSection user-visible copy must not expose protected_terms*",
  );
  assert.match(src, /没能读取全局保留原文列表，暂时不能编辑（防止覆盖已有数据）/);
  assert.match(src, /重新读取/);
  assert.match(src, /输入要保留原文的词，回车添加/);
  assert.doesNotMatch(src, /正在加载…/);
});

test("WD-R2 #3: TasksTab relies on DataTable default controlsThreshold (5)", () => {
  const src = fs.readFileSync(TASKS_TAB_PATH, "utf8");
  assert.doesNotMatch(
    src,
    /\bcontrolsThreshold\s*=/,
    "TasksTab must not override DataTable default controlsThreshold=5",
  );
  assert.equal(shouldShowControls(4, 5), false);
  assert.equal(shouldShowControls(5, 5), true);
});

test("WD-R2 #4: taskFilterBucket and buildTaskFilters split cancelled out of completed", async () => {
  const mod = (await import("../src/pages/tasks/tasks-view")) as {
    isDoneTaskState: (state?: string | null) => boolean;
    taskFilterBucket: (op: Pick<OperationItem, "state">) => string | null;
    buildTaskFilters: (
      ops: readonly Pick<OperationItem, "state">[],
      lang?: string | null,
    ) => Array<{ key: string; label: string; test: (row: OperationItem) => boolean }>;
  };

  assert.equal(mod.isDoneTaskState("success"), true);
  assert.equal(mod.isDoneTaskState("cancelled"), false);

  assert.equal(mod.taskFilterBucket({ state: "running" }), "running");
  assert.equal(mod.taskFilterBucket({ state: "pending_restart" }), "running");
  assert.equal(mod.taskFilterBucket({ state: "failed" }), "failed");
  assert.equal(mod.taskFilterBucket({ state: "interrupted" }), "failed");
  assert.equal(mod.taskFilterBucket({ state: "success" }), "done");
  assert.equal(mod.taskFilterBucket({ state: "cancelled" }), "cancelled");
  assert.notEqual(mod.taskFilterBucket({ state: "cancelled" }), "done");
  assert.equal(mod.taskFilterBucket({ state: "weird" as OperationItem["state"] }), null);

  const noCancelled = [
    makeOp({ id: "a", state: "failed" }),
    makeOp({ id: "b", state: "success" }),
  ];
  const filtersNoCancelled = mod.buildTaskFilters(noCancelled, "zh-CN");
  assert.deepEqual(
    filtersNoCancelled.map((f) => [f.key, f.label]),
    [
      ["running", "进行中"],
      ["failed", "失败"],
      ["done", "已完成"],
    ],
  );

  // 负向回归：1 失败 + 1 已取消 + 1 已完成 + 1 术语整理已跳过（WD-R4 起已跳过单独成桶，不算已完成）
  const ops = [
    makeOp({ id: "f1", state: "failed" }),
    makeOp({ id: "c1", state: "cancelled" }),
    makeOp({ id: "s1", state: "success" }),
    makeOp({ id: "s2", kind: "glossary_curate", state: "success", step: "no_new_cache" }),
  ];
  const filtersWithCancelled = mod.buildTaskFilters(ops, "zh-CN");
  assert.deepEqual(
    filtersWithCancelled.map((f) => [f.key, f.label]),
    [
      ["running", "进行中"],
      ["failed", "失败"],
      ["done", "已完成"],
      ["skipped", "已跳过"],
      ["cancelled", "已取消"],
    ],
  );
  const queried = applyTableQuery(
    ops,
    { search: "", filterKey: "done", page: 1, pageSize: 20 },
    { filters: filtersWithCancelled },
  );
  assert.deepEqual(queried.filterCounts, {
    running: 0,
    failed: 1,
    done: 1,
    skipped: 1,
    cancelled: 1,
  });
  assert.deepEqual(
    queried.pageRows.map((o) => o.id),
    ["s1"],
  );

  const tabSrc = fs.readFileSync(TASKS_TAB_PATH, "utf8");
  assert.match(tabSrc, /buildTaskFilters\(/);
});

test("WD-R2 #5: formatTaskTitle humanizes .gguf names and taskSummaryLine deduplicates status labels", async () => {
  const mod = (await import("../src/pages/tasks/tasks-view")) as {
    formatTaskTitle: (
      op: Pick<OperationItem, "kind" | "asset_kind" | "asset_id" | "deployment_id">,
      lang?: string | null,
    ) => string;
    taskSummaryLine: (
      op: OperationItem,
      statusLabel: string,
      lang?: string | null,
    ) => string | null;
    matchesTaskSearch: (op: OperationItem, needle: string, lang?: string | null) => boolean;
  };

  assert.equal(
    mod.formatTaskTitle(
      { kind: "install", asset_kind: "model", asset_id: "HY-MT1.5-1.8B-Q4_K_M.gguf" },
      "zh-CN",
    ),
    "下载与安装 · HY-MT1.5-1.8B（4 位量化）",
  );
  assert.equal(
    mod.formatTaskTitle(
      { kind: "install", asset_kind: "model", asset_id: "HY-MT1.5-1.8B-Q4_K_M.gguf" },
      "en",
    ),
    "Install · HY-MT1.5-1.8B (4-bit)",
  );
  assert.equal(
    mod.formatTaskTitle({ kind: "start", asset_id: "fixture.gguf" }, "zh-CN"),
    "启动实例 · fixture",
  );
  assert.equal(
    mod.formatTaskTitle({ kind: "update", asset_id: "0.2.12" }, "zh-CN"),
    "更新 mistral · v0.2.12",
  );
  assert.equal(
    mod.formatTaskTitle({ kind: "install", asset_kind: "engine", asset_id: "" }, "zh-CN"),
    "下载与安装 · 推理运行时",
  );

  assert.equal(
    mod.matchesTaskSearch(
      makeOp({ kind: "install", asset_id: "HY-MT1.5-1.8B-Q4_K_M.gguf", state: "cancelled" }),
      "4 位量化",
      "zh-CN",
    ),
    true,
  );

  assert.equal(mod.taskSummaryLine(makeOp({ state: "cancelled" }), "已取消", "zh-CN"), null);
  assert.equal(mod.taskSummaryLine(makeOp({ state: "success" }), "已完成", "zh-CN"), null);
  assert.equal(mod.taskSummaryLine(makeOp({ state: "success" }), "Completed", "en"), null);
  assert.equal(
    mod.taskSummaryLine(makeOp({ state: "unknown" as OperationItem["state"] }), "未知", "zh-CN"),
    null,
  );
  assert.equal(
    mod.taskSummaryLine(
      makeOp({ kind: "glossary_curate", state: "success", step: "no_new_cache" }),
      "已跳过",
      "zh-CN",
    ),
    "无新缓存，无需整理",
  );
  assert.equal(
    mod.taskSummaryLine(
      makeOp({ kind: "update", state: "success", step: "already_current", asset_id: "0.2.12" }),
      "已完成",
      "zh-CN",
    ),
    "已是最新版本 v0.2.12",
  );
  assert.ok(
    mod.taskSummaryLine(
      makeOp({ state: "failed", error: "networkError" }),
      "失败",
      "zh-CN",
    ),
  );
  assert.equal(
    mod.taskSummaryLine(makeOp({ state: "running", step: "verifying" }), "进行中", "zh-CN"),
    "正在校验完整性",
  );

  const tabSrc = fs.readFileSync(TASKS_TAB_PATH, "utf8");
  assert.match(tabSrc, /formatTaskTitle\(/);
  // WL 条目 10：任务行副行改由 formatTaskSubtitle（内部调 taskSummaryLine，并省略缺失后端）拼接。
  assert.match(tabSrc, /formatTaskSubtitle\(/);
});
