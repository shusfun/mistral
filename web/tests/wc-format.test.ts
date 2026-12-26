import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatAbsolute,
  formatBytes,
  formatCount,
  formatDuration,
  formatPercent,
  formatRelative,
  formatRelativeTitle,
  humanizeBackend,
  humanizeChannelKind,
  humanizePlatform,
} from "../src/format";
import {
  formatBytes as errorsFormatBytes,
  formatDurationMs as errorsFormatDurationMs,
} from "@shared/design-system/errors";
import { formatPercent as llmFormatPercent, relativeTime as llmRelativeTime } from "../src/llm-api";
import { formatStatsDuration } from "../src/stats-view";

test("formatBytes: units, precision, trimming, and boundaries", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1024), "1 KiB");
  assert.equal(formatBytes(1536), "1.5 KiB");
  assert.equal(formatBytes(137.06 * 1024 ** 2), "137.1 MiB");
  assert.equal(formatBytes(1.5 * 1024 ** 3), "1.5 GiB");
  assert.equal(formatBytes(1.25 * 1024 ** 3), "1.25 GiB");
  assert.equal(formatBytes(2 * 1024 ** 4), "2 TiB");
  assert.equal(formatBytes(null), "未知");
  assert.equal(formatBytes(undefined, "en"), "Unknown");
  assert.equal(formatBytes(NaN), "未知");
  assert.equal(formatBytes(Infinity, "en"), "Unknown");
  assert.equal(formatBytes(-1), "未知");
  assert.equal(formatBytes(-1, "en"), "Unknown");
  assert.equal(errorsFormatBytes(1024), "1 KiB");
});

test("formatPercent: ratios, extreme thresholds, trimming, and invalid inputs", () => {
  assert.equal(formatPercent(0), "0%");
  assert.equal(formatPercent(1), "100%");
  assert.equal(formatPercent(0.0004), "<0.1%");
  assert.equal(formatPercent(0.4), "40%");
  assert.equal(formatPercent(0.125), "12.5%");
  assert.equal(formatPercent(0.9995), ">99.9%");
  assert.equal(formatPercent(0.999), "99.9%");
  assert.equal(formatPercent(0.001), "0.1%");
  assert.equal(formatPercent(0.1234, "zh", { digits: 2 }), "12.34%");
  assert.equal(formatPercent(null), "未知");
  assert.equal(formatPercent(NaN, "en"), "Unknown");
  assert.equal(formatPercent(undefined, "en"), "Unknown");

  assert.equal(llmFormatPercent(null, false), "暂无查询");
  assert.equal(llmFormatPercent(null, true), "No lookups");
  assert.equal(llmFormatPercent(0.0004, false), "<0.1%");
  assert.equal(llmFormatPercent(0.4, true), "40%");
});

test("formatDuration: ms, s, min, h, rounding, and invalid inputs", () => {
  assert.equal(formatDuration(0), "0 ms");
  assert.equal(formatDuration(350), "350 ms");
  assert.equal(formatDuration(350.6), "351 ms");
  assert.equal(formatDuration(1200), "1.2 秒");
  assert.equal(formatDuration(1200, "en"), "1.2 s");
  assert.equal(formatDuration(3000), "3 秒");
  assert.equal(formatDuration(3000, "en"), "3 s");
  assert.equal(formatDuration(125000), "2 分 5 秒");
  assert.equal(formatDuration(125000, "en"), "2 min 5 s");
  assert.equal(formatDuration(120000), "2 分");
  assert.equal(formatDuration(3780000), "1 小时 3 分");
  assert.equal(formatDuration(3780000, "en"), "1 h 3 min");
  assert.equal(formatDuration(3600000), "1 小时");
  assert.equal(formatDuration(null), "未知");
  assert.equal(formatDuration(NaN, "en"), "Unknown");
  assert.equal(formatDuration(-5), "未知");

  assert.equal(errorsFormatDurationMs(1200, "en"), "1.2 s");
  assert.equal(formatStatsDuration(0), "0 ms");
  assert.equal(formatStatsDuration(null), "未知");
  assert.equal(formatStatsDuration(1600), "1.6 秒");
});

test("formatRelative / formatAbsolute / formatRelativeTitle: past, future, zone, and invalid", () => {
  const now = Date.UTC(2026, 11, 26, 14, 30, 0);
  assert.equal(formatRelative(null), "从未");
  assert.equal(formatRelative(undefined, "en"), "Never");
  assert.equal(formatRelative("", "zh"), "从未");
  assert.equal(formatRelative("abc"), "未知");
  assert.equal(formatRelative("abc", "en"), "Unknown");

  assert.equal(formatRelative(now - 30_000, "zh", now), "刚刚");
  assert.equal(formatRelative(now + 20_000, "en", now), "Just now");
  assert.equal(formatRelative(now - 5 * 60_000, "zh", now), "5 分钟前");
  assert.equal(formatRelative(now - 5 * 60_000, "en", now), "5 min ago");
  assert.equal(formatRelative(now + 3 * 3600_000, "zh", now), "3 小时后");
  assert.equal(formatRelative(now + 3 * 3600_000, "en", now), "in 3 h");
  assert.equal(formatRelative(now - 2 * 86_400_000, "zh", now), "2 天前");
  assert.equal(formatRelative(now + 2 * 86_400_000, "en", now), "in 2 d");

  const oldIso = new Date(now - 45 * 86_400_000).toISOString();
  assert.match(formatRelative(oldIso, "zh", now), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(formatRelative(oldIso, "en", now), formatAbsolute(oldIso, "en", { dateOnly: true }));

  const absWithZone = formatAbsolute(now, "zh", { withZone: true });
  assert.match(absWithZone, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\)$/);
  assert.equal(formatRelativeTitle(now, "en"), formatAbsolute(now, "en", { withZone: true }));
  assert.equal(formatAbsolute("abc"), "未知");
  assert.equal(formatAbsolute(null, "en"), "Unknown");

  assert.equal(llmRelativeTime(new Date(now - 5 * 60_000).toISOString(), false, now), "5 分钟前");
  assert.equal(llmRelativeTime(new Date(now + 3 * 3600_000).toISOString(), true, now), "in 3 h");
});

test("formatCount: thousands separator and invalid inputs", () => {
  assert.equal(formatCount(0), "0");
  assert.equal(formatCount(1234567, "zh"), "1,234,567");
  assert.equal(formatCount(1234567, "en"), "1,234,567");
  assert.equal(formatCount(null), "未知");
  assert.equal(formatCount(undefined, "en"), "Unknown");
  assert.equal(formatCount(NaN), "未知");
});

test("humanize*: backend, channel kind, and platform", () => {
  assert.equal(humanizeBackend("auto", "cuda"), "自动（当前 CUDA）");
  assert.equal(humanizeBackend("auto", "cuda", "en"), "Auto (currently CUDA)");
  assert.equal(humanizeBackend("auto", null, "zh"), "自动");
  assert.equal(humanizeBackend("cpu"), "CPU");
  assert.equal(humanizeBackend("cuda"), "CUDA");
  assert.equal(humanizeBackend("vulkan"), "Vulkan");
  assert.equal(humanizeBackend("metal"), "Metal");
  assert.equal(humanizeBackend(""), "未知");
  assert.equal(humanizeBackend(null, null, "en"), "Unknown");

  assert.equal(humanizeChannelKind("local"), "本地模型");
  assert.equal(humanizeChannelKind("local", "en"), "Local model");
  assert.equal(humanizeChannelKind("cloud"), "云端");
  assert.equal(humanizeChannelKind("llm", "en"), "Cloud");
  assert.equal(humanizeChannelKind("openai"), "云端");
  assert.equal(humanizeChannelKind("openai_chat"), "云端");
  assert.equal(humanizeChannelKind("openai_responses"), "云端");
  assert.equal(humanizeChannelKind("anthropic", "en"), "Cloud");
  assert.equal(humanizeChannelKind("gemini"), "云端");
  assert.equal(humanizeChannelKind("deepl"), "DeepL");
  assert.equal(humanizeChannelKind("cache"), "缓存命中");
  assert.equal(humanizeChannelKind("cache-template"), "缓存（模板）");
  assert.equal(humanizeChannelKind("term"), "保留原文");
  assert.equal(humanizeChannelKind("verbatim"), "代码块原样");
  assert.equal(humanizeChannelKind("custom_provider"), "custom_provider");
  assert.equal(humanizeChannelKind(""), "未知");

  assert.equal(humanizePlatform("windows/amd64"), "Windows · x64");
  assert.equal(humanizePlatform("windows/arm64"), "Windows · ARM64");
  assert.equal(humanizePlatform("darwin/arm64"), "macOS · Apple 芯片");
  assert.equal(humanizePlatform("darwin/arm64", "en"), "macOS · Apple silicon");
  assert.equal(humanizePlatform("darwin/amd64"), "macOS · Intel");
  assert.equal(humanizePlatform("linux/amd64"), "Linux · x64");
  assert.equal(humanizePlatform("linux/arm64"), "Linux · ARM64");
  assert.equal(humanizePlatform("freebsd/amd64"), "freebsd/amd64");
  assert.equal(humanizePlatform(""), "未知");
  assert.equal(humanizePlatform(undefined, "en"), "Unknown");
});
