// WL 管家复现：图片已加载时的 OCR 失败条仍无条件给「重试」，且翻译页没把 onNavigate 传给图片面板，
// 导致「去设置 → 高级」「查看运行日志」直达按钮在真实页面里出不来（WL 条目 3）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkFaultActions, resolveOcrEmptyActions } from "../src/fault-actions";

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

test("WL-lead: 翻译页把 onNavigate 透传给 ImageTranslatePane", () => {
  const src = read("pages/TranslatePage.tsx");
  const start = src.indexOf("<ImageTranslatePane");
  const block = src.slice(start, src.indexOf("/>", start));
  assert.match(block, /onNavigate=\{onNavigate\}/);
});

test("WL-lead: 图片已加载时 OCR 失败条按 resolveOcrEmptyActions 出按钮，不再硬写「重试」", () => {
  const src = read("pages/translate/ImageTranslatePane.tsx");
  assert.match(src, /resolveOcrEmptyActions\(/);
  assert.doesNotMatch(src, /\?\s*"Retry"\s*:\s*"重试"/);
});

test("WL-lead: 「重试不会成功」文案对应的按钮集合通过一致性校验", () => {
  const msg = "官方下载源没有适合本机的 OCR 版本，重试不会成功；可到「设置 → 高级」换下载镜像，或在「运行日志」查看详情。";
  const kinds = resolveOcrEmptyActions(msg, false).map((a) => a.kind);
  assert.deepEqual(checkFaultActions(msg, kinds), []);
  assert.ok(!kinds.includes("retry"));
});
