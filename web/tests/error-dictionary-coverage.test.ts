import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ERROR_DICTIONARY, resolveError } from "@shared/design-system/errors";
import "../src/manager-errors";
import { resolvePageError } from "../../extension/src/inpage/errors-lite";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
// 管理台：扫描全部后端包（下载、更新、归档、桌面等包的错误码会经 Operation.error 或接口错误到达管理台）。
const WEB_SCAN_DIRS = [path.join(REPO_ROOT, "internal")];
// 扩展：只能收到 HTTP 接口与路由错误，扫描 internal/app 与 internal/store。
const EXTENSION_SCAN_DIRS = [
  path.join(REPO_ROOT, "internal/app"),
  path.join(REPO_ROOT, "internal/store"),
];

const CODE_RE = /^[a-z][a-z0-9_]*$/;

// 显式白名单：仅内部控制流/不会返回给终端用户的错误码，每项必须写明理由。
const WEB_WHITELIST: Record<string, string> = {};
const EXTENSION_WHITELIST: Record<string, string> = {
  update_key_unconfigured: "仅补充资产（推理引擎/OCR）签名校验使用，浏览器扩展不会触发或收到此错误码",
};

function walkGoFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkGoFiles(full, out);
    else if (entry.name.endsWith(".go") && !entry.name.endsWith("_test.go")) {
      out.push(full);
    }
  }
  return out;
}

function collectBackendErrorCodes(scanDirs: readonly string[]): string[] {
  const codes = new Set<string>();
  for (const dir of scanDirs) {
    for (const file of walkGoFiles(dir)) {
      const content = fs.readFileSync(file, "utf8");
      for (const m of content.matchAll(/\bfail\s*\(\s*[^,]+,\s*[^,]+,\s*"([^"]+)"/g)) {
        if (CODE_RE.test(m[1])) codes.add(m[1]);
      }
      for (const m of content.matchAll(/\berrors\.New\s*\(\s*"([^"]+)"\s*\)/g)) {
        if (CODE_RE.test(m[1])) codes.add(m[1]);
      }
      for (const m of content.matchAll(/\bCode\s*:\s*"([^"]+)"/g)) {
        if (CODE_RE.test(m[1])) codes.add(m[1]);
      }
      // failDetail(w, status, "code", detail) 与 fmt.Errorf("code: %s", ...) 同样会成为用户可见错误码。
      for (const m of content.matchAll(/\bfailDetail\s*\(\s*[^,]+,\s*[^,]+,\s*"([^"]+)"/g)) {
        if (CODE_RE.test(m[1])) codes.add(m[1]);
      }
      for (const m of content.matchAll(/\bfmt\.Errorf\s*\(\s*"([a-z0-9_]+):/g)) {
        if (CODE_RE.test(m[1])) codes.add(m[1]);
      }
    }
  }
  return [...codes].sort();
}

const E1_CODES = [
  "cloud_upstream_forbidden",
  "cloud_quota_exhausted",
  "deepl_quota_exceeded",
  "cloud_param_unsupported",
  "cloud_bad_request",
];

test("后端错误码均在 Web 字典（ERROR_DICTIONARY + manager-errors）中有专属中英文文案", () => {
  const codes = collectBackendErrorCodes(WEB_SCAN_DIRS);
  assert.ok(codes.length > 0, "应扫描到后端错误码");
  const fallbackZh = resolveError("definitely_unknown_code_gate_check", "zh-CN").message;
  const fallbackEn = resolveError("definitely_unknown_code_gate_check", "en").message;
  const missing: string[] = [];

  for (const code of codes) {
    if (code in WEB_WHITELIST) continue;
    const entry = ERROR_DICTIONARY[code];
    const zh = resolveError(code, "zh-CN");
    const en = resolveError(code, "en");
    if (
      !entry ||
      !entry.zh ||
      !entry.en ||
      zh.message === fallbackZh ||
      en.message === fallbackEn
    ) {
      missing.push(code);
    }
  }

  assert.deepEqual(missing, [], `Web 错误字典缺少以下后端错误码 (${missing.length}): ${missing.join(", ")}`);
});

test("后端错误码均在扩展字典（errors-lite）中有专属中英文文案", () => {
  const codes = collectBackendErrorCodes(EXTENSION_SCAN_DIRS);
  assert.ok(codes.length > 0, "应扫描到后端错误码");
  const missing: string[] = [];

  for (const code of codes) {
    if (code in EXTENSION_WHITELIST) continue;
    const zh = resolvePageError(code, "zh-CN");
    const en = resolvePageError(code, "en");
    if (zh.message === "翻译未能完成。" || en.message === "Translation did not complete.") {
      missing.push(code);
    }
  }

  assert.deepEqual(missing, [], `扩展错误字典缺少以下后端错误码 (${missing.length}): ${missing.join(", ")}`);
});

test("E1 新错误码与 E3 local_http_NNN 在 Web 与扩展字典中均已覆盖", () => {
  const fallbackZh = resolveError("definitely_unknown_code_gate_check", "zh-CN").message;
  const fallbackEn = resolveError("definitely_unknown_code_gate_check", "en").message;
  const missingWeb: string[] = [];
  const missingExt: string[] = [];

  for (const code of E1_CODES) {
    const wz = resolveError(code, "zh-CN");
    const we = resolveError(code, "en");
    if (!wz.isKnown || !we.isKnown || wz.message === fallbackZh || we.message === fallbackEn) {
      missingWeb.push(code);
    }
    const ez = resolvePageError(code, "zh-CN");
    const ee = resolvePageError(code, "en");
    if (ez.message === "翻译未能完成。" || ee.message === "Translation did not complete.") {
      missingExt.push(code);
    }
  }

  const localZh = resolveError("local_http_502", "zh-CN");
  const localEn = resolveError("local_http_502", "en");
  const extLocalZh = resolvePageError("local_http_502", "zh-CN");
  const extLocalEn = resolvePageError("local_http_502", "en");

  assert.deepEqual(missingWeb, [], `Web 缺少 E1 错误码: ${missingWeb.join(", ")}`);
  assert.deepEqual(missingExt, [], `扩展缺少 E1 错误码: ${missingExt.join(", ")}`);
  assert.match(localZh.message, /本地 mistral 出错了（HTTP 502）/);
  assert.match(localEn.message, /local mistral/i);
  assert.match(extLocalZh.message, /本地 mistral 出错了（HTTP 502）/);
  assert.match(extLocalEn.message, /local mistral/i);
});
