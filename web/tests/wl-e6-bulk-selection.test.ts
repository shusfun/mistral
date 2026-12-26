import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as glossaryPageView from "../src/pages/glossary/glossary-page-view";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, "..");
const TERMS_TABLE_PATH = path.join(WEB_ROOT, "src", "pages", "glossary", "TermsTable.tsx");
const TERMS_TAB_PATH = path.join(WEB_ROOT, "src", "pages", "glossary", "TermsTab.tsx");

test("WL-E6 #1: remainingSelection keeps only failed ids that were selected", () => {
  const remainingSelection = (
    glossaryPageView as Record<string, unknown>
  ).remainingSelection as
    | ((selected: ReadonlySet<string>, failedIds: readonly number[]) => Set<string>)
    | undefined;
  assert.equal(typeof remainingSelection, "function", "expected remainingSelection export");

  // 部分失败：成功项 1、3 移出勾选，失败项 2 保持勾选
  const partial = remainingSelection!(new Set(["1", "2", "3"]), [2]);
  assert.deepEqual([...partial], ["2"]);

  // 全部成功：清空勾选
  const allOk = remainingSelection!(new Set(["1", "2"]), []);
  assert.equal(allOk.size, 0);

  // 全部失败：全部保留
  const allFailed = remainingSelection!(new Set(["4", "5"]), [4, 5]);
  assert.deepEqual([...allFailed].sort(), ["4", "5"]);

  // 失败列表中包含未勾选项：不新增原本未勾选的项
  const extraFailed = remainingSelection!(new Set(["1", "2"]), [2, 99]);
  assert.deepEqual([...extraFailed], ["2"]);

  // 空勾选：返回空集
  const empty = remainingSelection!(new Set(), [1, 2]);
  assert.equal(empty.size, 0);
});

test("WL-E6 #1: TermsTable does not blindly clear selection after bulk adopt/reject", () => {
  const tableSrc = fs.readFileSync(TERMS_TABLE_PATH, "utf8");
  assert.doesNotMatch(
    tableSrc,
    /onBulkAdopt\(ids\)\.then\(\(\)\s*=>\s*onSelectedChange\(new Set\(\)\)\)/,
    "TermsTable must not unconditionally clear selection after onBulkAdopt",
  );
  assert.doesNotMatch(
    tableSrc,
    /onBulkReject\(ids\)\.then\(\(\)\s*=>\s*onSelectedChange\(new Set\(\)\)\)/,
    "TermsTable must not unconditionally clear selection after onBulkReject",
  );
  assert.match(tableSrc, /onBulkAdopt:\s*\(ids:\s*number\[\]\)\s*=>\s*Promise<number\[\]>/);
  assert.match(tableSrc, /onBulkReject:\s*\(ids:\s*number\[\]\)\s*=>\s*Promise<number\[\]>/);

  const tabSrc = fs.readFileSync(TERMS_TAB_PATH, "utf8");
  assert.doesNotMatch(
    tabSrc,
    /preserveSelectedRef/,
    "TermsTab should not need preserveSelectedRef workaround once handlers return failedIds",
  );
});
