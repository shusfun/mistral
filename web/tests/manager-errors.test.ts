import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveError } from "@shared/design-system/errors";
import "../src/manager-errors";

// 管理台测试入口只测不依赖界面的纯模块；界面交互走真机截图验收。
test("已登记的错误码翻译成具体说明，而不是通用兜底句", () => {
  const fallback = resolveError("definitely_unknown_code", "zh-CN").message;
  assert.notEqual(resolveError("cloud_rate_limited", "zh-CN").message, fallback);
});

test("invalid_revision_key 错误码已映射为中英文可读文案", () => {
  const fallbackZh = resolveError("definitely_unknown_code", "zh-CN").message;
  const fallbackEn = resolveError("definitely_unknown_code", "en").message;
  const zh = resolveError("invalid_revision_key", "zh-CN");
  const en = resolveError("invalid_revision_key", "en");
  assert.equal(zh.isKnown, true);
  assert.equal(en.isKnown, true);
  assert.notEqual(zh.message, fallbackZh);
  assert.notEqual(en.message, fallbackEn);
  assert.match(zh.message, /修订/);
  assert.match(en.message, /revision/i);
});
