import { test } from "node:test";
import assert from "node:assert/strict";
import { formatEngineAssetSummary } from "../src/deployment-ops";
import { formatOperationTitle } from "../src/operation-labels";
import {
  applySavedChannelTest,
  buildTestRowFeedback,
  formatDrawerTestResult,
  type ChannelRowFeedback,
  type SessionTestOutcome,
} from "../src/pages/channels/channel-errors";
import type { ChannelView } from "../src/llm-types";
import type { OperationItem } from "../src/types";

function makeOp(overrides: Partial<OperationItem> = {}): OperationItem {
  return {
    id: "op-1",
    kind: "install",
    state: "failed",
    progress: 0,
    total: 0,
    step: "downloading",
    trace_id: "t-1",
    updated_at: "2026-12-24T01:00:00.000Z",
    ...overrides,
  };
}

const baseChannel: ChannelView = {
  id: "ch_relay",
  label: "v3-fake-relay",
  kind: "llm",
  protocol: "auto",
  base_url: "https://api.example.com",
  has_key: true,
  model: "quota-exhausted",
  enabled: true,
  params: { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true },
};

test("formatEngineAssetSummary: 正常、空 id、size 为 0、缺失版本或来源", () => {
  const fmtSrc = (s: string) =>
    s === "supplement" ? "补充运行时源" : s === "official" ? "官方源" : s;

  assert.equal(
    formatEngineAssetSummary(
      { id: "mistralrs-cuda.zip", version: "v0.9.5", size: 48 * 1024 * 1024, source: "supplement" },
      "zh-CN",
      fmtSrc,
    ),
    "匹配发行包：mistralrs-cuda.zip（v0.9.5 · 48 MiB · 补充运行时源）",
  );
  assert.equal(
    formatEngineAssetSummary(
      { id: "mistralrs-cuda.zip", version: "v0.9.5", size: 48 * 1024 * 1024, source: "supplement" },
      "en-US",
      () => "Supplement repo",
    ),
    "Matched package: mistralrs-cuda.zip (v0.9.5, 48 MiB, Supplement repo)",
  );

  // 未匹配到发行包：id 为空或 null/undefined 时返回 null
  assert.equal(formatEngineAssetSummary(null, "zh-CN", fmtSrc), null);
  assert.equal(formatEngineAssetSummary(undefined, "zh-CN", fmtSrc), null);
  assert.equal(
    formatEngineAssetSummary({ id: "", version: "", size: 0, source: "" }, "zh-CN", fmtSrc),
    null,
  );
  assert.equal(
    formatEngineAssetSummary({ id: "   ", version: "v0.9.5", size: 1024, source: "official" }, "zh-CN", fmtSrc),
    null,
  );

  // size 为 0 / 负数 / NaN 不显示体积
  const noSize = formatEngineAssetSummary(
    { id: "mistralrs-cpu.zip", version: "v0.9.5", size: 0, source: "official" },
    "zh-CN",
    fmtSrc,
  );
  assert.equal(noSize, "匹配发行包：mistralrs-cpu.zip（v0.9.5 · 官方源）");
  assert.ok(!noSize!.includes("0 B"));
  assert.ok(!noSize!.includes(" ·  · "));

  // 缺失版本或来源时不留空分隔符
  assert.equal(
    formatEngineAssetSummary(
      { id: "mistralrs-cpu.zip", version: "", size: 1024, source: "" },
      "zh-CN",
      fmtSrc,
    ),
    "匹配发行包：mistralrs-cpu.zip（1 KiB）",
  );
  assert.equal(
    formatEngineAssetSummary(
      { id: "mistralrs-cpu.zip", version: "", size: 0, source: "" },
      "zh-CN",
      fmtSrc,
    ),
    "匹配发行包：mistralrs-cpu.zip",
  );
});

test("formatOperationTitle: 运行时安装缺少 asset_id 显示对象名，其余保持现状", () => {
  assert.equal(
    formatOperationTitle(makeOp({ kind: "install", asset_kind: "engine", asset_id: "" }), "zh-CN"),
    "下载与安装 · 推理运行时",
  );
  assert.equal(
    formatOperationTitle(makeOp({ kind: "install", asset_kind: "engine", asset_id: "   " }), "en"),
    "Download & install · Inference runtime",
  );
  assert.equal(
    formatOperationTitle(
      makeOp({ kind: "install", asset_kind: "engine", asset_id: "mistralrs-cuda-x86_64.zip" }),
      "zh-CN",
    ),
    "下载与安装 · mistralrs-cuda-x86_64.zip",
  );
  assert.equal(
    formatOperationTitle(
      makeOp({ kind: "install", asset_kind: "engine", asset_id: "mistralrs-cuda-x86_64.zip" }),
      "en",
    ),
    "Install · mistralrs-cuda-x86_64.zip",
  );
  assert.equal(
    formatOperationTitle(
      makeOp({ kind: "install", asset_kind: "model", asset_id: "HY-MT1.5.gguf" }),
      "zh-CN",
    ),
    "下载与安装 · HY-MT1.5.gguf",
  );
  assert.equal(
    formatOperationTitle(makeOp({ kind: "prepare", deployment_id: "fast-slot" }), "zh-CN"),
    "部署准备与启动 · fast-slot",
  );
  assert.equal(
    formatOperationTitle(makeOp({ kind: "start" }), "zh-CN"),
    "启动实例",
  );
});

test("formatDrawerTestResult: 底栏去掉渠道与模型前缀，完整文案放 title", () => {
  const targetLabel = "v3-fake-relay · claude-temp-adapt";

  const ok = formatDrawerTestResult({
    result: { ok: true, latency_ms: 3, protocol: "anthropic" },
    targetLabel,
    protocolName: "Anthropic",
    lang: "zh-CN",
  });
  assert.deepEqual(ok, {
    text: "可用 · 3 ms · Anthropic",
    title: "v3-fake-relay · claude-temp-adapt：可用 · 3 ms · Anthropic",
  });

  const fail = formatDrawerTestResult({
    result: {
      ok: false,
      latency_ms: 120,
      error: "cloud_quota_exhausted",
      detail: "Insufficient quota, please check your billing balance",
    },
    targetLabel: "v3-fake-relay · quota-exhausted",
    lang: "zh-CN",
  });
  assert.ok(fail);
  assert.ok(!fail!.text.includes("v3-fake-relay"), `底栏不应含渠道前缀: ${fail!.text}`);
  assert.ok(!fail!.text.includes("quota-exhausted"), `底栏不应含模型前缀: ${fail!.text}`);
  assert.equal(fail!.text, "测试未通过：余额或额度已用尽");
  assert.ok(fail!.title.includes("v3-fake-relay · quota-exhausted"));
  assert.ok(fail!.title.includes("Insufficient quota"));

  const failEn = formatDrawerTestResult({
    result: {
      ok: false,
      latency_ms: 120,
      error: "cloud_quota_exhausted",
      detail: "Insufficient quota",
    },
    targetLabel: "relay · quota-model",
    lang: "en",
  });
  assert.ok(failEn);
  assert.equal(failEn!.text, "Test failed: Quota or balance exhausted");
  assert.ok(failEn!.title.includes("relay · quota-model"));

  const busy = formatDrawerTestResult({
    testing: true,
    targetLabel,
    lang: "zh-CN",
  });
  assert.deepEqual(busy, {
    text: "正在测试…",
    title: "正在测试 v3-fake-relay · claude-temp-adapt…",
  });
});

test("applySavedChannelTest: 抽屉测失败后保存，列表行写入 tests 与 rowFeedback（含原因与限流分级）", () => {
  const initial: {
    tests: Record<string, SessionTestOutcome>;
    rowFeedback: Record<string, ChannelRowFeedback>;
  } = { tests: {}, rowFeedback: {} };

  const failOutcome: SessionTestOutcome = {
    ok: false,
    latency_ms: 210,
    error: "cloud_quota_exhausted",
    detail: "Insufficient quota",
    at: 1700000000000,
    model: "quota-exhausted",
  };
  const afterFail = applySavedChannelTest(initial, baseChannel, failOutcome, "zh-CN");
  assert.equal(afterFail.tests[baseChannel.id], failOutcome);
  assert.equal(afterFail.rowFeedback[baseChannel.id]?.tone, "error");
  assert.ok(afterFail.rowFeedback[baseChannel.id]?.text.includes("余额或额度已用尽"));
  assert.ok(afterFail.rowFeedback[baseChannel.id]?.text.includes("Insufficient quota"));

  // 与行内点「测试」使用同一生成函数
  assert.deepEqual(
    afterFail.rowFeedback[baseChannel.id],
    buildTestRowFeedback(baseChannel, failOutcome, "zh-CN"),
  );

  // 限流失败应为 warn
  const rlOutcome: SessionTestOutcome = {
    ok: false,
    latency_ms: 95,
    error: "cloud_rate_limited",
    detail: "Too many requests",
    at: 1700000001000,
    model: "quota-exhausted",
  };
  const afterRl = applySavedChannelTest(initial, baseChannel, rlOutcome, "zh-CN");
  assert.equal(afterRl.rowFeedback[baseChannel.id]?.tone, "warn");
  assert.ok(afterRl.rowFeedback[baseChannel.id]?.text.includes("限流"));

  // 成功后保存，覆盖旧失败 feedback
  const okOutcome: SessionTestOutcome = {
    ok: true,
    latency_ms: 42,
    protocol: "anthropic",
    sample: "你好",
    at: 1700000002000,
    model: "quota-exhausted",
  };
  const afterOk = applySavedChannelTest(afterFail, baseChannel, okOutcome, "zh-CN");
  assert.equal(afterOk.tests[baseChannel.id], okOutcome);
  assert.equal(afterOk.rowFeedback[baseChannel.id]?.tone, "ok");
  assert.ok(afterOk.rowFeedback[baseChannel.id]?.text.includes("42 ms"));

  // 模型不匹配的测试结果不应误写到保存后的渠道行
  const mismatchOutcome: SessionTestOutcome = {
    ok: false,
    latency_ms: 100,
    error: "cloud_upstream_forbidden",
    at: 1700000003000,
    model: "other-model",
  };
  const unchanged = applySavedChannelTest(initial, baseChannel, mismatchOutcome, "zh-CN");
  assert.equal(unchanged.tests[baseChannel.id], undefined);
  assert.equal(unchanged.rowFeedback[baseChannel.id], undefined);
});
