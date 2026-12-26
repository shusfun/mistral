import { test } from "node:test";
import assert from "node:assert/strict";
import { formatBytes, formatRelative, formatRelativeTitle } from "../src/format";
import {
  SETTINGS_GROUPS,
  buildMaxRunningOptions,
  buildSettingsSearchIndex,
  deriveLegacyDirView,
  formatLastCheckText,
  formatMaxRunningLabel,
  parseIdleMinutesInput,
  searchSettings,
  settingsResetPayload,
  shouldCommitSetting,
  validateMirrorsText,
} from "../src/pages/settings/model";

test("SETTINGS_GROUPS 固定为 6 个分组且顺序正确", () => {
  assert.deepEqual(
    SETTINGS_GROUPS.map((g) => g.id),
    ["general", "translation", "runtime", "storage", "update", "advanced"],
  );
});

test("searchSettings: 搜索「主题」命中常规分组且只返回主题项", () => {
  const res = searchSettings("主题", buildSettingsSearchIndex());
  assert.equal(res.isFiltering, true);
  assert.deepEqual(res.groups, ["general"]);
  assert.deepEqual(res.items, ["theme"]);
  assert.deepEqual(res.byGroup.general, ["theme"]);
});

test("searchSettings: 负向 - 搜索「缓存不存在的词」返回空", () => {
  const res = searchSettings("缓存不存在的词", buildSettingsSearchIndex());
  assert.equal(res.isFiltering, true);
  assert.deepEqual(res.groups, []);
  assert.deepEqual(res.items, []);
});

test("searchSettings: 空关键词返回全部条目，pluginMode 排除开机自启与旧版数据", () => {
  const desktop = searchSettings("", buildSettingsSearchIndex({ pluginMode: false }));
  assert.equal(desktop.isFiltering, false);
  assert.ok(desktop.items.includes("launch_at_login"));
  assert.ok(desktop.items.includes("legacy_data"));

  const plugin = searchSettings("", buildSettingsSearchIndex({ pluginMode: true }));
  assert.ok(!plugin.items.includes("launch_at_login"));
  assert.ok(!plugin.items.includes("legacy_data"));
});

test("formatMaxRunningLabel 与 buildMaxRunningOptions: 0 显示自动，3 显示 3", () => {
  assert.equal(formatMaxRunningLabel(0, false), "自动（按可用内存）");
  assert.equal(formatMaxRunningLabel(3, false), "3");
  assert.equal(formatMaxRunningLabel(0, true), "Auto (by available memory)");
  assert.equal(formatMaxRunningLabel(undefined, false), "自动（按可用内存）");

  const opts = buildMaxRunningOptions(5, false);
  assert.equal(opts[0].value, "0");
  assert.equal(opts[0].label, "自动（按可用内存）");
  assert.ok(opts.some((o) => o.value === "5" && o.label === "5"));
  assert.ok(opts.some((o) => o.value === "3" && o.label === "3"));
});

test("deriveLegacyDirView 覆盖四态文案", () => {
  const checking = deriveLegacyDirView({ status: "checking" }, "zh-CN", formatBytes);
  assert.equal(checking.text, "正在检查旧版数据目录…");
  assert.equal(checking.canDelete, false);
  assert.equal(checking.canRetry, false);

  const failed = deriveLegacyDirView({ status: "error", message: "network" }, "zh-CN", formatBytes);
  assert.equal(failed.text, "检测失败 · 重试");
  assert.equal(failed.canDelete, false);
  assert.equal(failed.canRetry, true);

  const notFound = deriveLegacyDirView({ status: "not_found" }, "zh-CN", formatBytes);
  assert.equal(notFound.text, "未发现旧版数据目录。");
  assert.equal(notFound.canDelete, false);
  assert.equal(notFound.canRetry, false);

  const exists = deriveLegacyDirView(
    { status: "exists", path: "C:/legacy/mistral-gui", bytes: 2048 },
    "zh-CN",
    formatBytes,
  );
  assert.equal(exists.text, "C:/legacy/mistral-gui · 2 KiB");
  assert.equal(exists.canDelete, true);
  assert.equal(exists.canRetry, false);
});

test("settingsResetPayload 不含 protected_terms、渠道与 Token 字段", () => {
  const desktop = settingsResetPayload({ pluginMode: false });
  assert.equal(desktop.theme, "system");
  assert.equal(desktop.language, "zh-CN");
  assert.equal(desktop.launch_at_login, false);
  assert.equal(desktop.screenshot_hotkey, "");
  assert.equal(desktop.default_target_lang, "zh-CN");
  assert.equal(desktop.cold_start_fastlane, true);
  assert.equal(desktop.idle_minutes, 30);
  assert.equal(desktop.max_running_deployments, 0);
  assert.equal(desktop.auto_start, true);
  assert.deepEqual(desktop.mirrors, []);
  assert.deepEqual(desktop.allowed_extensions, []);

  for (const forbidden of [
    "protected_terms",
    "channels",
    "route_order",
    "token",
    "api_key",
    "cache_budget_bytes",
    "cache_fallback_any",
    "backend",
    "model",
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(desktop, forbidden),
      false,
      `重置载荷不应包含 ${forbidden}`,
    );
  }

  const plugin = settingsResetPayload({ pluginMode: true });
  assert.equal(plugin.idle_minutes, 10);
  assert.equal(Object.prototype.hasOwnProperty.call(plugin, "launch_at_login"), false);
});

test("shouldCommitSetting: 值未变不发请求", () => {
  assert.equal(shouldCommitSetting("dark", "dark"), false);
  assert.equal(shouldCommitSetting("  Alt+Shift+A  ", "Alt+Shift+A"), false);
  assert.equal(shouldCommitSetting("Alt+Shift+B", "Alt+Shift+A"), true);
  assert.equal(shouldCommitSetting(30, 30), false);
  assert.equal(shouldCommitSetting(15, 30), true);
  assert.equal(shouldCommitSetting(true, true), false);
  assert.equal(shouldCommitSetting(false, true), true);
  assert.equal(
    shouldCommitSetting(["https://a.example/", " "], ["https://a.example/"]),
    false,
  );
  assert.equal(
    shouldCommitSetting(["https://a.example/"], ["https://b.example/"]),
    true,
  );
});

test("parseIdleMinutesInput 与 validateMirrorsText 校验边界", () => {
  assert.deepEqual(parseIdleMinutesInput("0"), { ok: true, value: 0 });
  assert.deepEqual(parseIdleMinutesInput("1440"), { ok: true, value: 1440 });
  assert.equal(parseIdleMinutesInput("").ok, false);
  assert.equal(parseIdleMinutesInput("-1").ok, false);
  assert.equal(parseIdleMinutesInput("1441").ok, false);
  assert.equal(parseIdleMinutesInput("12.5").ok, false);

  assert.equal(validateMirrorsText("", false), null);
  assert.equal(validateMirrorsText("https://hf-mirror.com/", false), null);
  assert.notEqual(validateMirrorsText("http://insecure.example/", false), null);
  assert.notEqual(validateMirrorsText("https://hf-mirror.com/?a=1", false), null);
  assert.notEqual(validateMirrorsText("not-a-url", false), null);
});

test("formatLastCheckText 生成相对时间与悬停绝对时间", () => {
  const never = formatLastCheckText(
    { checkedAt: null, status: "never" },
    "zh-CN",
    formatRelative,
    formatRelativeTitle,
  );
  assert.equal(never.text, "尚未检查");
  assert.equal(never.title, undefined);

  const ts = Date.now();
  const current = formatLastCheckText(
    { checkedAt: ts, status: "already_current" },
    "zh-CN",
    formatRelative,
    formatRelativeTitle,
  );
  assert.equal(current.text, "刚刚 · 已是最新");
  assert.ok(current.title && current.title.includes("UTC"));
});
