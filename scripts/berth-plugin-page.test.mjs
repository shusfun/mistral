import "./test-sandbox.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pagePath = path.join(repoRoot, "berth", "page", "index.html");

test("berth/page/index.html meets P1-11 experience and theme contract", () => {
  const html = fs.readFileSync(pagePath, "utf8");

  // Unique init() and no waking ensureService during load/refresh.
  const initDefs = html.match(/function\s+init\s*\(/g) ?? [];
  assert.equal(initDefs.length, 1, `expected exactly 1 init() definition, got ${initDefs.length}`);

  const ensureCalls = html.match(/ensureService\s*\(/g) ?? [];
  assert.equal(ensureCalls.length, 1, "only openManage() may call ensureService('infer')");

  const refreshBlock = html.match(/async function refresh\(\)[\s\S]*?\n      \}/);
  assert.ok(refreshBlock, "refresh() must exist");
  assert.ok(!refreshBlock[0].includes("ensureService"), "refresh() must stay read-only and never call ensureService");

  // No hardcoded address or non-actionable copy.
  assert.ok(!html.includes("127.0.0.1:19820"), "must not hardcode 127.0.0.1:19820");
  assert.ok(!html.includes("下载大模型期间请勿休眠"), "must remove non-actionable sleep instruction");
  assert.ok(!html.includes("session_code_status_"), "must not leak raw session_code_status_ strings");

  // Purge Warm Graphite fallbacks (light + dark) and odd radii.
  for (const token of ["#f6f5f3", "#ffffff", "#1f6f78", "#efedea", "#201f1d", "#272624", "#2a8f9b", "#31302d"]) {
    assert.ok(html.includes(token), `missing Warm Graphite fallback color ${token}`);
  }
  assert.ok(html.includes("prefers-color-scheme: dark"), "must include dark mode fallback media query");
  assert.ok(html.includes("details") && html.includes("开发者详情"), "must collapse technical details under 开发者详情");
  assert.ok(html.includes("credentials_pending"), "must read credentials_pending");
  assert.ok(html.includes("系统钥匙串当前不可读，解锁后将自动完成迁移，已有配置未丢失"), "must show gentle pending migration copy");
  assert.ok(html.includes("service_disabled"), "must handle service_disabled error");
});
