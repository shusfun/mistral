import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { formatLastTestSummary } from "../src/pages/channels/channel-display";

test("WL-E5 #12: formatLastTestSummary 覆盖未测试、正常、失败与无时间戳", () => {
  const now = Date.parse("2026-12-27T00:00:00.000Z");

  assert.deepEqual(formatLastTestSummary(null, { en: false, now }), {
    text: "未测试",
    title: "未测试",
    untested: true,
  });
  assert.deepEqual(formatLastTestSummary(undefined, { en: true, now }), {
    text: "Not tested",
    title: "Not tested",
    untested: true,
  });

  const okNoTime = formatLastTestSummary(
    { ok: true, at: Number.NaN, latency: 36 },
    { en: false, now },
  );
  assert.equal(okNoTime.untested, false);
  assert.equal(okNoTime.text, "正常");
  assert.ok(okNoTime.title.includes("36 ms"));

  const failNoDetail = formatLastTestSummary(
    { ok: false, at: now - 60_000 },
    { en: true, now },
  );
  assert.equal(failNoDetail.untested, false);
  assert.match(failNoDetail.text, /Failed$/);
});

test("WL-E5 #12: ChannelRowList 承接态显式 state='ok' 且本地行最近测试统一显示「未测试」", () => {
  const src = readFileSync(
    resolve(import.meta.dirname, "../src/pages/channels/ChannelRowList.tsx"),
    "utf8",
  );
  assert.match(
    src,
    /state=\{isActivePrimary\s*\?\s*"ok"\s*:\s*toneToStatusState\(status\.tone\)\}/,
    "Backup/承接态 StatusText 必须显式传 state=\"ok\"",
  );
  assert.equal(
    src.includes("ch-latency-empty"),
    false,
    "本地模型行不应再使用 ch-latency-empty 渲染「—」",
  );
  assert.equal(
    /isLocal\s*\?\s*\(\s*<span class="rt-latency[^"]*">—<\/span>/.test(src),
    false,
    "最近测试列没测过应统一显示「未测试」，不能混用「—」",
  );
});

test("WL-E5 #12: channels.css 在 900 宽下不隐藏最近测试字段", () => {
  const css = readFileSync(
    resolve(import.meta.dirname, "../src/pages/channels/channels.css"),
    "utf8",
  );
  const mqStart = css.indexOf("@media (max-width: 900px)");
  assert.ok(mqStart >= 0, "缺少 @media (max-width: 900px)");
  const narrow = css.slice(mqStart);
  assert.equal(
    /\.rt-latency[^{]*\{[^}]*display\s*:\s*none/.test(narrow),
    false,
    "900 宽下不应隐藏最近测试字段 (.rt-latency)",
  );
});
