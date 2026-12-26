import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyTableQuery,
  pruneSelection,
  shouldShowControls,
  toggleAllOnPage,
  toggleSelection,
  type TableFilter,
} from "../src/ui/data-table-model";

interface Row {
  id: string;
  name: string;
  state: "ok" | "fault" | "off";
}

const SAMPLE_ROWS: Row[] = [
  { id: "1", name: "OpenAI Main", state: "ok" },
  { id: "2", name: "OpenAI Backup", state: "fault" },
  { id: "3", name: "OpenAI Legacy", state: "off" },
  { id: "4", name: "DeepL Pro", state: "ok" },
  { id: "5", name: "DeepL Free", state: "fault" },
  { id: "6", name: "Local Mistral", state: "ok" },
  { id: "7", name: "Local Qwen", state: "fault" },
];

const FILTERS: TableFilter<Row>[] = [
  { key: "ok", label: "正常", test: (r) => r.state === "ok" },
  { key: "fault", label: "故障", test: (r) => r.state === "fault" },
  { key: "off", label: "停用", test: (r) => r.state === "off" },
];

const MATCH = (r: Row, needle: string) => r.name.toLowerCase().includes(needle);

test("applyTableQuery: 搜索 + 筛选 + 分页组合，filterCounts 按搜索后计数", () => {
  const res = applyTableQuery(
    SAMPLE_ROWS,
    { search: "  openai ", filterKey: "fault", page: 1, pageSize: 2 },
    { match: MATCH, filters: FILTERS },
  );
  assert.equal(res.total, 7);
  assert.deepEqual(res.filterCounts, { ok: 1, fault: 1, off: 1 });
  assert.equal(res.filteredTotal, 1);
  assert.equal(res.pageCount, 1);
  assert.equal(res.page, 1);
  assert.deepEqual(
    res.pageRows.map((r) => r.id),
    ["2"],
  );
});

test("applyTableQuery: 分页与页码越界夹回", () => {
  const high = applyTableQuery(
    SAMPLE_ROWS,
    { search: "", filterKey: null, page: 99, pageSize: 3 },
    { match: MATCH, filters: FILTERS },
  );
  assert.equal(high.pageCount, 3);
  assert.equal(high.page, 3);
  assert.deepEqual(
    high.pageRows.map((r) => r.id),
    ["7"],
  );

  const low = applyTableQuery(
    SAMPLE_ROWS,
    { search: "", filterKey: null, page: 0, pageSize: 3 },
    { match: MATCH, filters: FILTERS },
  );
  assert.equal(low.page, 1);
  assert.deepEqual(
    low.pageRows.map((r) => r.id),
    ["1", "2", "3"],
  );
});

test("applyTableQuery: pageSize=null 不分页", () => {
  const res = applyTableQuery(
    SAMPLE_ROWS,
    { search: "", filterKey: null, page: 5, pageSize: null },
    { match: MATCH, filters: FILTERS },
  );
  assert.equal(res.pageCount, 1);
  assert.equal(res.page, 1);
  assert.equal(res.filteredTotal, 7);
  assert.equal(res.pageRows.length, 7);
});

test("applyTableQuery: 负向 - 空数组返回 pageCount=1、page=1、pageRows=[]", () => {
  const res = applyTableQuery(
    [] as Row[],
    { search: "abc", filterKey: "fault", page: 3, pageSize: 10 },
    { match: MATCH, filters: FILTERS },
  );
  assert.equal(res.total, 0);
  assert.equal(res.filteredTotal, 0);
  assert.equal(res.pageCount, 1);
  assert.equal(res.page, 1);
  assert.deepEqual(res.pageRows, []);
  assert.deepEqual(res.filterCounts, { ok: 0, fault: 0, off: 0 });
});

test("applyTableQuery: 未知 filterKey 回退为未筛选", () => {
  const res = applyTableQuery(
    SAMPLE_ROWS,
    { search: "", filterKey: "nonexistent", page: 1, pageSize: null },
    { match: MATCH, filters: FILTERS },
  );
  assert.equal(res.filteredTotal, 7);
  assert.equal(res.pageRows.length, 7);
});

test("shouldShowControls: 默认阈值 5 与自定义阈值", () => {
  assert.equal(shouldShowControls(0), false);
  assert.equal(shouldShowControls(4), false);
  assert.equal(shouldShowControls(5), true);
  assert.equal(shouldShowControls(12), true);
  assert.equal(shouldShowControls(2, 3), false);
  assert.equal(shouldShowControls(3, 3), true);
});

test("toggleSelection: 添加与取消且不修改原集合", () => {
  const initial = new Set(["a"]);
  const added = toggleSelection(initial, "b");
  assert.deepEqual([...initial], ["a"]);
  assert.deepEqual([...added], ["a", "b"]);
  const removed = toggleSelection(added, "a");
  assert.deepEqual([...removed], ["b"]);
});

test("toggleAllOnPage: 两次调用回到原状且保留其他页已选项", () => {
  const initial = new Set(["other"]);
  const once = toggleAllOnPage(initial, ["p1", "p2"]);
  assert.deepEqual([...once], ["other", "p1", "p2"]);
  const twice = toggleAllOnPage(once, ["p1", "p2"]);
  assert.deepEqual([...twice], ["other"]);

  const allAlready = new Set(["other", "p1", "p2"]);
  const cleared = toggleAllOnPage(allAlready, ["p1", "p2"]);
  assert.deepEqual([...cleared], ["other"]);
  const restored = toggleAllOnPage(cleared, ["p1", "p2"]);
  assert.deepEqual([...restored], ["other", "p1", "p2"]);
});

test("pruneSelection: 去掉数据刷新后消失的键且不修改原集合", () => {
  const selected = new Set(["1", "2", "3"]);
  const pruned = pruneSelection(selected, ["2", "4"]);
  assert.deepEqual([...selected], ["1", "2", "3"]);
  assert.deepEqual([...pruned], ["2"]);
});
