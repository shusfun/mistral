import assert from "node:assert/strict";
import test from "node:test";
import * as cacheViewMod from "../src/cache-view";
import * as glossaryViewMod from "../src/glossary-view";
import type { CacheScopeStat, ChannelView } from "../src/llm-types";
import * as opLabelsMod from "../src/operation-labels";

type FormatCacheModelDisplayFn = (
  scope: Pick<CacheScopeStat, "route_id" | "model" | "model_label" | "scope">,
  en: boolean,
) => string;

type IsSkippedStepFn = (step?: string | null) => boolean;

const LOCAL_HASH_SCOPE =
  "local:265b2e615a7dc9b06c435dc878829ad99a512ba2:4383ac0c9988776655443322:qingyi-paragraph-v3-hunyuan-mt-1";
const LOCAL_HASH_MODEL =
  "265b2e615a7dc9b06c435dc878829ad99a512ba2:4383ac0c9988776655443322";

test("v0211 #1: formatCacheModelDisplay 消除本地权重哈希并保留原始 model 供精确清理", () => {
  const cv = cacheViewMod as Record<string, unknown>;
  const formatModel = cv.formatCacheModelDisplay as FormatCacheModelDisplayFn | undefined;
  assert.equal(typeof formatModel, "function", "formatCacheModelDisplay should be exported");

  // 无 model_label 时从尾段策略名还原可读名
  const derived = formatModel!(
    {
      scope: LOCAL_HASH_SCOPE,
      route_id: "local",
      model: LOCAL_HASH_MODEL,
    },
    false,
  );
  assert.equal(derived, "hunyuan-mt-1");
  assert.doesNotMatch(derived, /[0-9a-f]{16,}/i);

  // 带 -tv2 后缀的尾段策略名同样去掉后缀
  assert.equal(
    formatModel!(
      {
        scope: `${LOCAL_HASH_SCOPE}-tv2`,
        route_id: "local",
        model: LOCAL_HASH_MODEL,
      },
      false,
    ),
    "hunyuan-mt-1",
  );

  // 有可读 model_label 时优先返回 model_label
  assert.equal(
    formatModel!(
      {
        scope: LOCAL_HASH_SCOPE,
        route_id: "local",
        model: LOCAL_HASH_MODEL,
        model_label: "Hunyuan-MT-7B",
      },
      false,
    ),
    "Hunyuan-MT-7B",
  );

  // model_label 本身是 hex 哈希时忽略并回退到可读名
  assert.equal(
    formatModel!(
      {
        scope: LOCAL_HASH_SCOPE,
        route_id: "local",
        model: LOCAL_HASH_MODEL,
        model_label: "265b2e615a7dc9b06c435dc878829ad99a512ba2",
      },
      false,
    ),
    "hunyuan-mt-1",
  );

  // 无法从尾段还原时回退内置本地模型文案
  assert.equal(
    formatModel!(
      {
        scope: `local:${LOCAL_HASH_MODEL}`,
        route_id: "local",
        model: LOCAL_HASH_MODEL,
      },
      false,
    ),
    "内置本地模型",
  );
  assert.equal(
    formatModel!(
      {
        scope: `local:${LOCAL_HASH_MODEL}`,
        route_id: "local",
        model: LOCAL_HASH_MODEL,
      },
      true,
    ),
    "Built-in local model",
  );

  // 尾段仅含 qingyi-paragraph-v3-tv2 时不误还原为 "tv2"
  assert.equal(
    formatModel!(
      {
        scope: `local:${LOCAL_HASH_MODEL}:qingyi-paragraph-v3-tv2`,
        route_id: "local",
        model: LOCAL_HASH_MODEL,
      },
      false,
    ),
    "内置本地模型",
  );

  // 云端模型与空 model / 旧 scope
  assert.equal(
    formatModel!(
      {
        scope: "cloud:ch_cawo:claude-haiku-5-5:qingyi-paragraph-v3-tv3",
        route_id: "ch_cawo",
        model: "claude-haiku-5-5",
      },
      false,
    ),
    "claude-haiku-5-5",
  );
  assert.equal(
    formatModel!({ scope: "ch_empty:default", route_id: "ch_empty" }, false),
    "—",
  );
  assert.equal(formatModel!({ scope: "legacy:old.host" }, false), "legacy:old.host");

  // aggregateCacheScopes 输出可读 modelLabel 并保留原始 model 供 buildCacheClearTarget
  const ch: ChannelView = {
    id: "ch_cawo",
    label: "cawo",
    kind: "llm",
    protocol: "anthropic",
    base_url: "https://example.com",
    has_key: true,
    model: "claude-haiku-5-5",
    enabled: true,
    params: { temperature: 0, max_tokens: 0, disable_thinking: true },
  };
  const rows = cacheViewMod.aggregateCacheScopes(
    [
      {
        scope: LOCAL_HASH_SCOPE,
        route_id: "local",
        model: LOCAL_HASH_MODEL,
        entries: 5000,
        bytes: 1_000_000,
        hits: 0,
        misses: 0,
      },
      {
        scope: `${LOCAL_HASH_SCOPE}-tv2`,
        route_id: "local",
        model: LOCAL_HASH_MODEL,
        entries: 832,
        bytes: 100_000,
        hits: 0,
        misses: 0,
      },
      {
        scope: "cloud:ch_cawo:claude-haiku-5-5:qingyi-paragraph-v3-tv3",
        route_id: "ch_cawo",
        model: "claude-haiku-5-5",
        entries: 558,
        bytes: 200_000,
        hits: 0,
        misses: 2,
      },
    ],
    [ch],
    false,
  );

  assert.equal(rows.length, 2);
  const localRow = rows[0] as cacheViewMod.AggregatedCacheRow & { modelLabel?: string };
  assert.equal(localRow.route_id, "local");
  assert.equal(localRow.model, LOCAL_HASH_MODEL);
  assert.equal(localRow.modelLabel, "hunyuan-mt-1");
  assert.equal(localRow.scopeCount, 2);
  assert.deepEqual(cacheViewMod.buildCacheClearTarget(localRow), {
    route_id: "local",
    model: LOCAL_HASH_MODEL,
  });

  const cloudRow = rows[1] as cacheViewMod.AggregatedCacheRow & { modelLabel?: string };
  assert.equal(cloudRow.modelLabel, "claude-haiku-5-5");
});

test("v0211 #2: isGlossaryCurateSkippedStep 精确识别全部 6 个跳过态且 OPERATION_STEP_LABELS 含 no_pending", () => {
  const ol = opLabelsMod as Record<string, unknown>;
  const isSkipped = ol.isGlossaryCurateSkippedStep as IsSkippedStepFn | undefined;
  assert.equal(typeof isSkipped, "function", "isGlossaryCurateSkippedStep should be exported");

  const skippedSteps = [
    "no_new_cache",
    "no_new_cloud_cache",
    "daily_limit_reached",
    "curate_model_unavailable",
    "no_candidates",
    "no_pending",
  ];
  for (const step of skippedSteps) {
    assert.equal(isSkipped!(step), true, `expected ${step} to be skipped`);
  }

  for (const step of ["ready", "curating", "", null, undefined, "unknown_step"]) {
    assert.equal(isSkipped!(step), false, `expected ${String(step)} NOT to be skipped`);
  }

  assert.deepEqual(opLabelsMod.OPERATION_STEP_LABELS.no_pending, {
    zh: "没有待确认术语",
    en: "No pending terms",
  });
});

test("v0211 #3: formatCurateBatchSummary 支持 AI 复审批次并保持既有批次文案，formatCurateSkipReason 支持 no_pending", () => {
  assert.equal(glossaryViewMod.formatCurateSkipReason("no_pending", false), "没有待确认术语");
  assert.equal(glossaryViewMod.formatCurateSkipReason("no_pending", true), "No pending terms");

  const aiReviewBatch: glossaryViewMod.GlossaryBatchView = {
    id: "b_review",
    target_lang: "zh-CN",
    added_count: 12,
    updated_count: 3,
    pending_count: 0,
    rejected_count: 20,
    calls_used: 2,
    status: "done",
    created_at: 3000,
  };
  assert.deepEqual(glossaryViewMod.formatCurateBatchSummary(aiReviewBatch, false), {
    tone: "ok",
    text: "AI 自动采纳 15 条、驳回杂词 20 条、用掉 2 次调用",
  });
  assert.deepEqual(glossaryViewMod.formatCurateBatchSummary(aiReviewBatch, true), {
    tone: "ok",
    text: "AI adopted 15, rejected 20, 2 call(s)",
  });

  // 纯手动驳回批次保持不变
  const manualRejectBatch: glossaryViewMod.GlossaryBatchView = {
    id: "b_reject",
    target_lang: "zh-CN",
    added_count: 0,
    updated_count: 0,
    pending_count: 0,
    rejected_count: 354,
    calls_used: 0,
    status: "done",
    created_at: 4000,
  };
  assert.deepEqual(glossaryViewMod.formatCurateBatchSummary(manualRejectBatch, false), {
    tone: "ok",
    text: "已驳回 354 条待确认",
  });
  assert.deepEqual(glossaryViewMod.formatCurateBatchSummary(manualRejectBatch, true), {
    tone: "ok",
    text: "Rejected 354 pending term(s)",
  });

  // 常规整理批次保持不变
  const normalBatch: glossaryViewMod.GlossaryBatchView = {
    id: "b_normal",
    target_lang: "zh-CN",
    added_count: 4,
    updated_count: 1,
    pending_count: 2,
    rejected_count: 0,
    calls_used: 3,
    status: "done",
    created_at: 5000,
  };
  assert.deepEqual(glossaryViewMod.formatCurateBatchSummary(normalBatch, false), {
    tone: "ok",
    text: "新增 4 条、修改 1 条、待确认 2 条、用掉 3 次调用",
  });
  assert.deepEqual(glossaryViewMod.formatCurateBatchSummary(normalBatch, true), {
    tone: "ok",
    text: "Added 4, updated 1, pending 2, 3 call(s)",
  });
});
