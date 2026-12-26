import assert from "node:assert/strict";
import { test } from "node:test";
import { formatBytes } from "@shared/design-system/format";

test("WH-E1 #6: formatBytes 整数 MiB 不带多余小数（512 MiB）", () => {
  assert.equal(formatBytes(512 * 1024 * 1024), "512 MiB");
  assert.notEqual(formatBytes(512 * 1024 * 1024), "512.00 MiB");
  assert.equal(formatBytes(1024 * 1024, "en"), "1 MiB");
});
