import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePageError } from "../src/inpage/errors-lite";

test("errors-lite: 精确匹配取消码，不误判含 abort/cancel 子串的错误", () => {
  assert.equal(resolvePageError("CANCELLED", "zh-CN").isCancelled, true);
  assert.equal(resolvePageError("user_cancelled", "zh-CN").isCancelled, true);
  assert.equal(resolvePageError("cancelled", "zh-CN").isCancelled, true);
  assert.equal(resolvePageError("AbortError", "zh-CN").isCancelled, true);

  assert.equal(resolvePageError("abort_reason_invalid", "zh-CN").isCancelled, false);
  assert.equal(resolvePageError("cannot_cancel_completed", "zh-CN").isCancelled, false);
});

test("errors-lite: HTTP 动态码细分 400/404/413/5xx 与 local_http_NNN", () => {
  assert.match(resolvePageError("http_400", "zh-CN").message, /参数/);
  assert.match(resolvePageError("http_404", "zh-CN").message, /404/);
  assert.match(resolvePageError("http_413", "zh-CN").message, /过大|413/);
  assert.match(resolvePageError("http_502", "zh-CN").message, /暂时不可用|内部异常/);
  assert.match(resolvePageError("local_http_500", "zh-CN").message, /本地 mistral 出错了（HTTP 500）/);
  assert.match(resolvePageError("local_http_500", "en").message, /local mistral/i);
});
