import assert from "node:assert/strict";
import test from "node:test";
import { ERROR_DICTIONARY, resolveError } from "@shared/design-system/errors";
import "../src/manager-errors";
import * as cacheViewMod from "../src/cache-view";
import { probeErrorMessage } from "../src/pages/channels/channel-errors";
import * as glossaryViewMod from "../src/glossary-view";
import * as longTaskMod from "../src/long-task";
import * as opLabelsMod from "../src/operation-labels";
import * as overviewViewMod from "../src/overview-view";
import * as statsViewMod from "../src/stats-view";
import type { ClientStatsView, RouteStatsView, StatsResponse } from "../src/types";

function makeRoute(overrides: Partial<RouteStatsView> = {}): RouteStatsView {
  return {
    route_id: "ch_a",
    route_label: "Channel A",
    model: "model-a",
    total_segments: 0,
    success_count: 0,
    failure_count: 0,
    request_count: 0,
    cache_hits: 0,
    term_kept: 0,
    verbatim_count: 0,
    fallback_count: 0,
    chars: 0,
    success_rate: null,
    p50_ms: 0,
    p95_ms: 0,
    errors: {},
    ...overrides,
  };
}

function makeClient(overrides: Partial<ClientStatsView> = {}): ClientStatsView {
  return {
    client_key: "glossary_curate:default",
    client_type: "glossary_curate",
    client_id: "default",
    display_name: "术语整理",
    total_segments: 0,
    success_count: 0,
    failure_count: 0,
    request_count: 0,
    cache_hits: 0,
    term_kept: 0,
    verbatim_count: 0,
    fallback_count: 0,
    chars: 0,
    success_rate: null,
    cache_hit_rate: null,
    p50_ms: 0,
    p95_ms: 0,
    primary_route_id: "",
    primary_route_label: "",
    primary_model: "",
    errors: {},
    routes: [],
    ...overrides,
  };
}

test("v0212 #1: stats deterministic sorting, primary model selection, non-segment row & curation-only window", () => {
  const sv = statsViewMod as Record<string, unknown>;
  const sortRouteStats = sv.sortRouteStats as
    | ((routes: readonly RouteStatsView[]) => RouteStatsView[])
    | undefined;
  const pickPrimaryRoute = sv.pickPrimaryRoute as
    | ((routes: readonly RouteStatsView[]) => RouteStatsView | null)
    | undefined;
  const isNonSegmentRequestRow = sv.isNonSegmentRequestRow as
    | ((row: { total_segments: number; request_count?: number }) => boolean)
    | undefined;

  assert.equal(typeof sortRouteStats, "function", "sortRouteStats should be exported");
  assert.equal(typeof pickPrimaryRoute, "function", "pickPrimaryRoute should be exported");
  assert.equal(typeof isNonSegmentRequestRow, "function", "isNonSegmentRequestRow should be exported");

  // claude-sonnet-5 has request_count=4, success_count=0; old haiku has request_count=0, success_count=0
  const routes: RouteStatsView[] = [
    makeRoute({ route_id: "cache", model: "", total_segments: 100 }),
    makeRoute({ route_id: "ch_b", model: "claude-haiku-5-5", request_count: 0, success_count: 0, total_segments: 0 }),
    makeRoute({ route_id: "ch_c", model: "claude-sonnet-5", request_count: 4, success_count: 0, total_segments: 0 }),
    makeRoute({ route_id: "ch_a", model: "z-model", request_count: 4, success_count: 0, total_segments: 0 }),
    makeRoute({ route_id: "ch_a", model: "a-model", request_count: 4, success_count: 0, total_segments: 0 }),
    makeRoute({ route_id: "ch_d", model: "gpt-5", request_count: 1, success_count: 1, total_segments: 1 }),
  ];

  const sorted = sortRouteStats!(routes);
  assert.deepEqual(
    sorted.map((r) => `${r.route_id}:${r.model}`),
    [
      "ch_d:gpt-5",
      "ch_a:a-model",
      "ch_a:z-model",
      "ch_c:claude-sonnet-5",
      "cache:",
      "ch_b:claude-haiku-5-5",
    ],
  );

  // primary skips cache/term/verbatim and picks claude-sonnet-5 over old haiku when no segment successes exist
  const onlyNoSeg = [
    makeRoute({ route_id: "cache", model: "", total_segments: 20 }),
    makeRoute({ route_id: "ch_old", model: "claude-haiku-5-5", request_count: 0, success_count: 0, total_segments: 0 }),
    makeRoute({ route_id: "ch_new", model: "claude-sonnet-5", request_count: 3, success_count: 0, total_segments: 0 }),
  ];
  assert.equal(pickPrimaryRoute!(onlyNoSeg)?.model, "claude-sonnet-5");

  // non-segment request row check
  assert.equal(isNonSegmentRequestRow!({ total_segments: 0, request_count: 3 }), true);
  assert.equal(isNonSegmentRequestRow!({ total_segments: 0, request_count: 0 }), false);
  assert.equal(isNonSegmentRequestRow!({ total_segments: 1, request_count: 3 }), false);
  assert.equal(isNonSegmentRequestRow!({ total_segments: 0 }), false);

  // curation-only window (total_segments=0, total_requests=3) is NOT empty
  const curateOnly: StatsResponse = {
    window: "today",
    window_start: "",
    window_end: "",
    timezone: "CST",
    total_segments: 0,
    total_requests: 3,
    clients: [makeClient({ request_count: 3, chars: 1200 })],
  };
  const summary = statsViewMod.summarizeStatsWindow(curateOnly);
  assert.equal(summary.hasData, true);
  assert.equal(summary.totalSegments, 0);
  assert.equal(summary.totalRequests, 3);
  assert.equal(summary.totalChars, 1200);

  // genuinely empty window (both 0)
  const trulyEmpty: StatsResponse = {
    window: "today",
    window_start: "",
    window_end: "",
    timezone: "CST",
    total_segments: 0,
    total_requests: 0,
    clients: [makeClient({ request_count: 0 })],
  };
  assert.equal(statsViewMod.summarizeStatsWindow(trulyEmpty).hasData, false);

  // missing total_requests with total_segments=0 and no client requests stays empty
  const missingReq: StatsResponse = {
    window: "today",
    window_start: "",
    window_end: "",
    timezone: "CST",
    total_segments: 0,
    clients: [makeClient({ request_count: undefined })],
  };
  assert.equal(statsViewMod.summarizeStatsWindow(missingReq).hasData, false);
});

test("v0212 #2: resolveCurateTestTarget never mixes model from another channel", () => {
  const gv = glossaryViewMod as Record<string, unknown>;
  const resolveTarget = gv.resolveCurateTestTarget as
    | ((
        cfg: { channel_id?: string; model?: string },
        models: readonly glossaryViewMod.CurateModelOptionView[] | undefined,
      ) => { channelId: string; model: string })
    | undefined;
  assert.equal(typeof resolveTarget, "function", "resolveCurateTestTarget should be exported");

  const models: glossaryViewMod.CurateModelOptionView[] = [
    { channel_id: "ch_default", channel_label: "Default", model: "claude-haiku-5-5", label: "Default · haiku", is_default: true },
    { channel_id: "ch_custom", channel_label: "Custom", model: "gpt-4o-mini", label: "Custom · gpt-4o-mini" },
  ];

  // explicit channel + empty model MUST NOT fall back to ch_default's model
  assert.deepEqual(resolveTarget!({ channel_id: "ch_other", model: "" }, models), {
    channelId: "ch_other",
    model: "",
  });

  // explicit channel + empty model picks THAT channel's own model if listed
  assert.deepEqual(resolveTarget!({ channel_id: "ch_custom", model: "" }, models), {
    channelId: "ch_custom",
    model: "gpt-4o-mini",
  });

  // explicit channel + explicit model kept as-is
  assert.deepEqual(resolveTarget!({ channel_id: "ch_custom", model: "gpt-5" }, models), {
    channelId: "ch_custom",
    model: "gpt-5",
  });

  // empty channel_id follows default channel + model
  assert.deepEqual(resolveTarget!({ channel_id: "", model: "" }, models), {
    channelId: "ch_default",
    model: "claude-haiku-5-5",
  });

  // probeErrorMessage translates known error codes rather than emitting raw code
  const authZh = probeErrorMessage("cloud_auth_rejected", "zh-CN");
  assert.doesNotMatch(authZh, /^cloud_auth_rejected$/);
  assert.match(authZh, /Key/);
});

test("v0212 #3: glossary batch model, audit_active summary & skip reasons (manual_mode/manual_only/no_active_auto)", () => {
  const gv = glossaryViewMod as Record<string, unknown>;
  const formatCurateBatchModel = gv.formatCurateBatchModel as
    | ((batch: glossaryViewMod.GlossaryBatchView) => string)
    | undefined;
  assert.equal(typeof formatCurateBatchModel, "function", "formatCurateBatchModel should be exported");

  assert.equal(
    formatCurateBatchModel!({
      id: "b1",
      target_lang: "zh-CN",
      added_count: 0,
      updated_count: 0,
      pending_count: 0,
      rejected_count: 0,
      calls_used: 1,
      status: "done",
      created_at: 1,
      channel_label: "Sub2API",
      model: "claude-sonnet-5",
    }),
    "Sub2API · claude-sonnet-5",
  );
  assert.equal(
    formatCurateBatchModel!({
      id: "b2",
      target_lang: "zh-CN",
      added_count: 0,
      updated_count: 0,
      pending_count: 0,
      rejected_count: 0,
      calls_used: 1,
      status: "done",
      created_at: 1,
      model: "claude-sonnet-5",
    }),
    "claude-sonnet-5",
  );
  assert.equal(
    formatCurateBatchModel!({
      id: "b3",
      target_lang: "zh-CN",
      added_count: 0,
      updated_count: 0,
      pending_count: 0,
      rejected_count: 0,
      calls_used: 0,
      status: "done",
      created_at: 1,
    }),
    "",
  );

  // skip reasons
  assert.equal(glossaryViewMod.formatCurateSkipReason("manual_only", false), "设为仅手动整理");
  assert.equal(glossaryViewMod.formatCurateSkipReason("manual_only", true), "Manual only");
  assert.equal(glossaryViewMod.formatCurateSkipReason("manual_mode", false), "设为仅手动整理");
  assert.equal(glossaryViewMod.formatCurateSkipReason("manual_mode", true), "Manual only");
  assert.equal(glossaryViewMod.formatCurateSkipReason("no_active_auto", false), "没有可清洗的自动术语");
  assert.equal(glossaryViewMod.formatCurateSkipReason("no_active_auto", true), "No auto terms to audit");

  // operation-labels no_active_auto
  assert.equal(opLabelsMod.isGlossaryCurateSkippedStep("no_active_auto"), true);
  assert.deepEqual(opLabelsMod.OPERATION_STEP_LABELS.no_active_auto, {
    zh: "没有可清洗的自动术语",
    en: "No auto terms to audit",
  });

  // audit_active with changes
  assert.deepEqual(
    glossaryViewMod.formatCurateBatchSummary(
      {
        id: "b_audit_1",
        target_lang: "zh-CN",
        added_count: 0,
        updated_count: 3,
        pending_count: 0,
        rejected_count: 5,
        calls_used: 2,
        status: "done",
        reason: "audit_active",
        created_at: 100,
      },
      false,
    ),
    {
      tone: "ok",
      text: "AI 清洗已生效术语：修订 3 条、清理脏词 5 条、用掉 2 次调用",
    },
  );
  // audit_active with 0 changes
  assert.deepEqual(
    glossaryViewMod.formatCurateBatchSummary(
      {
        id: "b_audit_0",
        target_lang: "zh-CN",
        added_count: 0,
        updated_count: 0,
        pending_count: 0,
        rejected_count: 0,
        calls_used: 1,
        status: "done",
        reason: "audit_active",
        created_at: 101,
      },
      false,
    ),
    {
      tone: "ok",
      text: "AI 清洗已生效术语：未发现脏词、用掉 1 次调用",
    },
  );
  assert.deepEqual(
    glossaryViewMod.formatCurateBatchSummary(
      {
        id: "b_audit_0_en",
        target_lang: "zh-CN",
        added_count: 0,
        updated_count: 0,
        pending_count: 0,
        rejected_count: 0,
        calls_used: 1,
        status: "done",
        reason: "audit_active",
        created_at: 102,
      },
      true,
    ),
    {
      tone: "ok",
      text: "AI audited active terms: no noisy terms found, 1 call(s)",
    },
  );
});

test("v0212 #4: operation toast detail, model refresh filter & #settings route alias", () => {
  const ol = opLabelsMod as Record<string, unknown>;
  const formatToast = ol.formatOperationToastMessage as
    | ((op: { kind: string; asset_id?: string; detail?: string }, lang?: string | null) => string)
    | undefined;
  const shouldRefreshModels = ol.shouldRefreshModelsForOperation as
    | ((kind?: string | null) => boolean)
    | undefined;

  assert.equal(typeof formatToast, "function", "formatOperationToastMessage should be exported");
  assert.equal(typeof shouldRefreshModels, "function", "shouldRefreshModelsForOperation should be exported");

  assert.equal(
    formatToast!(
      { kind: "glossary_curate", detail: "AI 自动采纳 8 条、驳回杂词 3 条" },
      "zh-CN",
    ),
    "术语整理已完成：AI 自动采纳 8 条、驳回杂词 3 条。",
  );
  assert.equal(
    formatToast!({ kind: "glossary_curate", detail: "术语整理已完成。" }, "zh-CN"),
    "术语整理已完成。",
  );
  assert.equal(
    formatToast!({ kind: "install", asset_id: "HY-MT1.5.gguf" }, "zh-CN"),
    "下载与安装已完成：HY-MT1.5.gguf。",
  );
  assert.equal(
    formatToast!({ kind: "update", asset_id: "0.2.12", detail: "Updated to v0.2.12." }, "en"),
    "Update mistral completed: Updated to v0.2.12.",
  );

  for (const kind of ["install", "import", "prepare", "fallback_cpu", "start", "stop", "restart"]) {
    assert.equal(shouldRefreshModels!(kind), true, `${kind} should refresh models`);
  }
  for (const kind of ["glossary_curate", "ocr_install", "update", ""]) {
    assert.equal(shouldRefreshModels!(kind), false, `${kind} should NOT refresh models`);
  }

  // #settings route alias
  const lt = longTaskMod as Record<string, unknown>;
  const parseHashRoute = lt.parseHashRoute as
    | ((hash: string) => { route: string; subPath: string })
    | undefined;
  assert.equal(typeof parseHashRoute, "function", "parseHashRoute should be exported");
  assert.equal(longTaskMod.sanitizeRouteId("settings"), "settings");
  assert.equal(longTaskMod.sanitizeRouteId("#settings"), "settings");
  assert.deepEqual(parseHashRoute!("#settings"), { route: "settings", subPath: "" });
  assert.deepEqual(parseHashRoute!("#settings/sub"), { route: "settings", subPath: "sub" });
  assert.deepEqual(longTaskMod.resolveExchangeHash("#exchange=abc&route=settings"), {
    code: "abc",
    nextHash: "#settings",
  });
});

test("v0212 #5: cache budget validation, overview non-segment copy & new cloud error codes", () => {
  const cv = cacheViewMod as Record<string, unknown>;
  const validateBudget = cv.validateCacheBudgetMiB as
    | ((raw: number) => { valid: boolean; mib: number; error: "invalid" | "range" | null })
    | undefined;
  assert.equal(typeof validateBudget, "function", "validateCacheBudgetMiB should be exported");
  assert.equal(validateBudget!(512).valid, true);
  assert.equal(validateBudget!(32).valid, true);
  assert.equal(validateBudget!(16384).valid, true);
  assert.equal(validateBudget!(16).error, "range");
  assert.equal(validateBudget!(20000).error, "range");
  assert.equal(validateBudget!(NaN).error, "invalid");
  assert.equal(validateBudget!(0).error, "range");

  const ov = overviewViewMod as Record<string, unknown>;
  const formatTodayStatsMetric = ov.formatTodayStatsMetric as
    | ((
        stats: { total_segments: number; total_requests?: number } | null | undefined,
        opts: { en: boolean; curateText: string; formatNum: (n: number, en: boolean) => string; unknownText: string },
      ) => { label: string; value: string; sub: string })
    | undefined;
  assert.equal(typeof formatTodayStatsMetric, "function", "formatTodayStatsMetric should be exported");

  const curateOnly = formatTodayStatsMetric!(
    { total_segments: 0, total_requests: 3 },
    { en: false, curateText: "术语整理空闲", formatNum: (n) => String(n), unknownText: "未知" },
  );
  assert.equal(curateOnly.label, "今日请求");
  assert.equal(curateOnly.value, "3 次请求");
  assert.match(curateOnly.sub, /非翻译段落/);

  const normal = formatTodayStatsMetric!(
    { total_segments: 12, total_requests: 5 },
    { en: false, curateText: "术语整理空闲", formatNum: (n) => String(n), unknownText: "未知" },
  );
  assert.equal(normal.label, "今日翻译");
  assert.equal(normal.value, "12 段");

  // cloud_timeout & cloud_response_truncated registered in manager-errors
  assert.ok(ERROR_DICTIONARY.cloud_timeout?.zh && ERROR_DICTIONARY.cloud_timeout?.en);
  assert.ok(ERROR_DICTIONARY.cloud_response_truncated?.zh && ERROR_DICTIONARY.cloud_response_truncated?.en);
  assert.equal(resolveError("cloud_timeout", "zh-CN").isKnown, true);
  assert.equal(resolveError("cloud_response_truncated", "en").isKnown, true);
});
