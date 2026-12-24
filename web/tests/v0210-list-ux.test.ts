import assert from "node:assert/strict";
import test from "node:test";
import * as glossaryViewMod from "../src/glossary-view";

type CleanExampleFn = (raw: string) => string;
type FormatExamplesFn = (examples: readonly string[] | undefined, maxCount?: number) => string;
type PaginateFn = <T>(
  items: readonly T[],
  page: number,
  pageSize: number,
) => {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
};

test("v0210 #1: cleanGlossaryExampleText 与 formatGlossaryExamples 剥离 __QY*__ 占位符、清理标点空格、去重并限制 2 条", () => {
  const gv = glossaryViewMod as Record<string, unknown>;
  const clean = gv.cleanGlossaryExampleText as CleanExampleFn | undefined;
  const format = gv.formatGlossaryExamples as FormatExamplesFn | undefined;

  assert.equal(typeof clean, "function", "cleanGlossaryExampleText should be exported");
  assert.equal(typeof format, "function", "formatGlossaryExamples should be exported");

  assert.equal(
    clean!("__QY0__The technique of indexing, instead of using an __QY1__ statement ."),
    "The technique of indexing, instead of using an statement.",
  );
  assert.equal(
    clean!("  ( __QY9000__foo__QY1__ ,  bar :  baz ;  qux ?  end ! )  "),
    "(foo, bar: baz; qux? end!)",
  );
  assert.equal(clean!("__QY0__ __QY1__"), "");
  assert.equal(clean!(""), "");

  assert.equal(format!(undefined), "");
  assert.equal(format!([]), "");
  assert.equal(
    format!([
      "__QY0__   ",
      "__QY0__Alpha   example , __QY1__here .",
      "__QY2__Alpha example, __QY3__here.",
      "Beta __QY9000__second (  note ) !",
      "Gamma third should be truncated.",
    ]),
    "Alpha example, here. / Beta second (note)!",
  );
  assert.equal(
    format!(
      [
        "First __QY0__example.",
        "Second __QY1__example.",
        "Third __QY2__example.",
      ],
      3,
    ),
    "First example. / Second example. / Third example.",
  );
});

test("v0210 #2: paginateItems 覆盖首页、末页、越界页码自动 clamp、空列表与切换 pageSize", () => {
  const gv = glossaryViewMod as Record<string, unknown>;
  const paginate = gv.paginateItems as PaginateFn | undefined;

  assert.equal(typeof paginate, "function", "paginateItems should be exported");

  const empty = paginate!([], 3, 25);
  assert.deepEqual(empty, {
    items: [],
    page: 1,
    pageSize: 25,
    total: 0,
    totalPages: 1,
    startIndex: 0,
    endIndex: 0,
  });

  const rows = Array.from({ length: 53 }, (_, i) => i + 1);

  const first = paginate!(rows, 1, 25);
  assert.equal(first.page, 1);
  assert.equal(first.pageSize, 25);
  assert.equal(first.total, 53);
  assert.equal(first.totalPages, 3);
  assert.equal(first.startIndex, 1);
  assert.equal(first.endIndex, 25);
  assert.equal(first.items.length, 25);
  assert.equal(first.items[0], 1);
  assert.equal(first.items[24], 25);

  const last = paginate!(rows, 3, 25);
  assert.equal(last.page, 3);
  assert.equal(last.startIndex, 51);
  assert.equal(last.endIndex, 53);
  assert.deepEqual(last.items, [51, 52, 53]);

  const over = paginate!(rows, 99, 25);
  assert.equal(over.page, 3);
  assert.equal(over.startIndex, 51);
  assert.equal(over.endIndex, 53);

  const under = paginate!(rows, 0, 25);
  assert.equal(under.page, 1);
  assert.equal(under.startIndex, 1);
  assert.equal(under.endIndex, 25);

  const badSize = paginate!(rows, 1, 0);
  assert.equal(badSize.pageSize, 25);
  assert.equal(badSize.totalPages, 3);
  assert.equal(badSize.endIndex, 25);

  const resized = paginate!(rows, 3, 50);
  assert.equal(resized.page, 2);
  assert.equal(resized.totalPages, 2);
  assert.equal(resized.startIndex, 51);
  assert.equal(resized.endIndex, 53);
  assert.deepEqual(resized.items, [51, 52, 53]);
});

test("v0210 #3: formatCurateBatchSummary 对纯驳回批次输出友好中英文摘要且保持既有批次格式", () => {
  const rejectBatch: glossaryViewMod.GlossaryBatchView = {
    id: "b_reject",
    target_lang: "zh-CN",
    added_count: 0,
    updated_count: 0,
    pending_count: 0,
    rejected_count: 354,
    calls_used: 0,
    status: "done",
    created_at: 1000,
  };
  assert.deepEqual(glossaryViewMod.formatCurateBatchSummary(rejectBatch, false), {
    tone: "ok",
    text: "已驳回 354 条待确认",
  });
  assert.deepEqual(glossaryViewMod.formatCurateBatchSummary(rejectBatch, true), {
    tone: "ok",
    text: "Rejected 354 pending term(s)",
  });

  const normalDone: glossaryViewMod.GlossaryBatchView = {
    id: "b_done",
    target_lang: "zh-CN",
    added_count: 3,
    updated_count: 1,
    pending_count: 2,
    rejected_count: 0,
    calls_used: 4,
    status: "done",
    created_at: 2000,
  };
  assert.deepEqual(glossaryViewMod.formatCurateBatchSummary(normalDone, false), {
    tone: "ok",
    text: "新增 3 条、修改 1 条、待确认 2 条、用掉 4 次调用",
  });
  assert.deepEqual(glossaryViewMod.formatCurateBatchSummary(normalDone, true), {
    tone: "ok",
    text: "Added 3, updated 1, pending 2, 4 call(s)",
  });

  const skipped: glossaryViewMod.GlossaryBatchView = {
    ...normalDone,
    status: "skipped",
    reason: "no_new_cache",
  };
  assert.equal(glossaryViewMod.formatCurateBatchSummary(skipped, false).tone, "warn");
  assert.match(glossaryViewMod.formatCurateBatchSummary(skipped, false).text, /已跳过/);

  const failed: glossaryViewMod.GlossaryBatchView = {
    ...normalDone,
    status: "failed",
    reason: "timeout",
  };
  assert.equal(glossaryViewMod.formatCurateBatchSummary(failed, false).tone, "error");
  assert.match(glossaryViewMod.formatCurateBatchSummary(failed, false).text, /整理失败：timeout/);

  const undone: glossaryViewMod.GlossaryBatchView = {
    ...normalDone,
    status: "undone",
  };
  assert.deepEqual(glossaryViewMod.formatCurateBatchSummary(undone, false), {
    tone: "muted",
    text: "已撤销",
  });
});
