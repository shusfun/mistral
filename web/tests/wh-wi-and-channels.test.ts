import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { formatAbsolute, formatRelative, formatRelativeTitle } from "@shared/design-system/format";
import { aggregateCacheScopes } from "../src/cache-view";
import { pairingDialogTitle } from "../src/pairing-copy";
import { formatCacheLastWritten } from "../src/pages/cache/model";
import { formatChannelRowTypeTag } from "../src/pages/channels/channel-display";
import { tokenMaskHint } from "../src/pages/connection/model";
import { instancePrimaryActionLabel } from "../src/pages/local-models/instances-view";
import {
  SETTINGS_PRESERVED_FIELDS,
  SETTINGS_RESET_FIELDS,
  buildResetConfirmDetail,
  formatLastCheckText,
} from "../src/pages/settings/model";

test("WH-E3 #11: 配对弹窗标题使用全角问号", () => {
  for (const reauth of [false, true, undefined]) {
    const zh = pairingDialogTitle(reauth, false);
    assert.equal(zh.includes("?"), false, `标题不应含半角 ?: ${zh}`);
    assert.equal(zh.endsWith("？"), true, `标题应以全角 ？ 结尾: ${zh}`);
  }
});

test("WH-E3 #12: 渠道行唯一类型标签只展示云端大模型/本地模型/DeepL", () => {
  assert.equal(formatChannelRowTypeTag(true, undefined, false), "本地模型");
  assert.equal(formatChannelRowTypeTag(true, undefined, true), "Local model");
  assert.equal(formatChannelRowTypeTag(false, "llm", false), "云端大模型");
  assert.equal(formatChannelRowTypeTag(false, "llm", true), "Cloud LLM");
  assert.equal(formatChannelRowTypeTag(false, "deepl", false), "DeepL");
});

test("WH-E3 #13: 实例主动作取消动词统一为「取消」", () => {
  assert.equal(instancePrimaryActionLabel("abort", "zh-CN"), "取消");
  assert.equal(instancePrimaryActionLabel("abort", "en"), "Cancel");
});

test("WH-E3 #14a: 本机 API Token 优先消费 status.manager_token_hint", () => {
  assert.equal(tokenMaskHint("", "mst_…9f0c", false), "mst_…9f0c");
  const src = readFileSync(
    resolve(import.meta.dirname, "../src/pages/connection/LocalApiTab.tsx"),
    "utf8",
  );
  assert.match(src, /data\.manager_token_hint/);
});

test("WH-E3 #14b: 缓存详情最近写入聚合取最新时间并格式化，无值或非法返回「—」", () => {
  const rows = aggregateCacheScopes(
    [
      {
        scope: "s1",
        route_id: "ch1",
        model: "m1",
        entries: 2,
        bytes: 100,
        hits: 1,
        misses: 0,
        last_written_at: "2026-12-27T01:00:00Z",
      },
      {
        scope: "s2",
        route_id: "ch1",
        model: "m1",
        entries: 3,
        bytes: 200,
        hits: 2,
        misses: 1,
        last_written_at: "2026-12-27T02:30:00Z",
      },
    ],
    [{ id: "ch1", label: "Test", kind: "llm", base_url: "https://a.example", has_key: true, enabled: true, params: { temperature: 0, max_tokens: 0, disable_thinking: true } }],
    false,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].last_written_at, "2026-12-27T02:30:00Z");

  const now = Date.parse("2026-12-27T02:35:00Z");
  const formatted = formatCacheLastWritten(rows[0].last_written_at, "zh-CN", now);
  assert.equal(formatted.missing, false);
  assert.equal(formatted.text, formatRelative(rows[0].last_written_at, "zh-CN", now));
  assert.equal(formatted.title, formatAbsolute(rows[0].last_written_at, "zh-CN", { withZone: true }));

  assert.deepEqual(formatCacheLastWritten(undefined, "zh-CN"), { text: "—", missing: true });
  assert.deepEqual(formatCacheLastWritten("", "en"), { text: "—", missing: true });
  assert.deepEqual(formatCacheLastWritten("not-a-date", "zh-CN"), { text: "—", missing: true });
});

test("WH-E3 #14c: 更新上次检查格式化展示相对时间与版本", () => {
  const ts = Date.now();
  const res = formatLastCheckText(
    { checkedAt: ts, status: "checked", version: "v1.2.3" },
    "zh-CN",
    formatRelative,
    formatRelativeTitle,
  );
  assert.equal(res.text, "刚刚（v1.2.3）");
  assert.ok(res.title && res.title.includes("UTC"));

  const noVer = formatLastCheckText(
    { checkedAt: ts, status: "checked" },
    "zh-CN",
    formatRelative,
    formatRelativeTitle,
  );
  assert.equal(noVer.text, "刚刚");
});

test("WH-E3 #14d: 设置重置确认弹窗字段集合与后端 settingsReset 严格一致", () => {
  // 对齐后端 internal/app/http_settings.go:321-330 settingsReset 注释与源码
  const expectedReset = [
    "theme",
    "backend",
    "auto_start",
    "idle_minutes",
    "mirrors",
    "max_running_deployments",
    "cold_start_fastlane",
    "cache_fallback_any",
    "default_target_lang",
    "cache_budget_bytes",
    "screenshot_hotkey",
    "launch_at_login",
    "cloud_image_confirmed",
  ];
  const expectedPreserved = [
    "channels",
    "route_order",
    "token",
    "allowed_extensions",
    "protected_terms",
    "glossary_curate",
    "language",
    "deployments",
    "model",
    "engine",
    "highest_seen_version",
    "update_release_epoch",
    "translation_cache",
  ];
  assert.deepEqual([...SETTINGS_RESET_FIELDS], expectedReset);
  assert.deepEqual([...SETTINGS_PRESERVED_FIELDS], expectedPreserved);

  const desktopDetail = buildResetConfirmDetail({ pluginMode: false, lang: "zh-CN" });
  assert.ok(desktopDetail.includes("将被重置："));
  assert.ok(desktopDetail.includes("会保留："));
  assert.ok(desktopDetail.includes("开机静默启动"));
  assert.ok(desktopDetail.includes("界面语言"));
  assert.ok(desktopDetail.includes("翻译缓存数据"));

  const pluginDetail = buildResetConfirmDetail({ pluginMode: true, lang: "zh-CN" });
  assert.equal(pluginDetail.includes("开机静默启动"), false);

  const advSrc = readFileSync(
    resolve(import.meta.dirname, "../src/pages/settings/AdvancedGroup.tsx"),
    "utf8",
  );
  assert.match(advSrc, /"\/api\/v1\/settings\/reset"/);
  assert.match(advSrc, /buildResetConfirmDetail\(/);
});
