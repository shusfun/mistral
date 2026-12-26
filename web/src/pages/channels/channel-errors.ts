// 渠道错误翻译、严重度分级、参数自适应文案与测试反馈构造。
import { resolveError } from "@shared/design-system/errors";
import "../../manager-errors";
import type { ChannelKind, ChannelTestResult, ChannelView } from "../../llm-types";

export interface SessionTestOutcome extends ChannelTestResult {
  at: number;
  model?: string;
}

export interface ChannelRowFeedback {
  tone: "ok" | "warn" | "error";
  text: string;
  detail?: string;
  at: number;
}

export interface DrawerTestResultText {
  text: string;
  title: string;
}

const TRANSIENT_ERROR_CODES = new Set([
  "cloud_rate_limited",
  "cloud_connection_failed",
  "rate_limited",
  "networkError",
  "operation_failed",
  "runtime_cooldown",
]);

/**
 * 严重度分级：
 * - "error"（红）：需要用户动手（拒绝访问、额度不足、Key 无效、参数不支持、配置/地址错误、非 408/429 的 4xx）。
 * - "warn"（黄）：会自愈（限流、临时网络/上游 5xx、408、429、529）。
 */
export function classifyChannelErrorTone(code?: string): "error" | "warn" {
  const c = (code || "").trim();
  if (!c) return "error";
  if (TRANSIENT_ERROR_CODES.has(c)) return "warn";
  const httpMatch = /^(?:http_|HTTP_|DEEPL_HTTP_)(\d{3})$/.exec(c);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    if (status === 408 || status === 429 || status >= 500) return "warn";
    return "error";
  }
  return "error";
}

function extractTextFromJsonObject(obj: unknown): string {
  if (!obj || typeof obj !== "object") return "";
  const rec = obj as Record<string, unknown>;
  const nestedErr = rec.error;
  if (nestedErr && typeof nestedErr === "object") {
    const msg = (nestedErr as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
  if (typeof nestedErr === "string" && nestedErr.trim()) return nestedErr.trim();
  if (typeof rec.detail === "string" && rec.detail.trim()) return rec.detail.trim();
  if (typeof rec.error_description === "string" && rec.error_description.trim()) {
    return rec.error_description.trim();
  }
  return "";
}

function unescapeJsonStringFragment(raw: string): string {
  return raw
    .replace(/\\n/g, " ")
    .replace(/\\r/g, " ")
    .replace(/\\t/g, " ")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

/** 清理上游错误摘要：原始 JSON/HTML 提取人话文本，压平空白并截断前 200 个 Unicode 字符。 */
export function normalizeErrorDetail(detail?: string | null): string {
  let clean = (detail || "").trim();
  if (!clean) return "";

  if (/^<!doctype\b|^<html\b/i.test(clean)) {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(clean);
    if (titleMatch?.[1]) {
      clean = titleMatch[1];
    } else {
      clean = clean
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ");
    }
  } else if (clean.startsWith("{") || clean.startsWith("[")) {
    let extracted = "";
    try {
      extracted = extractTextFromJsonObject(JSON.parse(clean));
    } catch {
      const msgMatch =
        /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(clean) ||
        /"detail"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(clean) ||
        /"error_description"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(clean) ||
        /"error"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(clean);
      if (msgMatch?.[1]) {
        extracted = unescapeJsonStringFragment(msgMatch[1]);
      }
    }
    clean = extracted;
  }

  clean = clean.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const chars = Array.from(clean);
  return chars.length > 200 ? chars.slice(0, 200).join("") : clean;
}

/** 抽屉和列表页共用的探测/路由错误翻译：全部走 resolveError，并按需附加人话 detail。 */
export function probeErrorMessage(
  code: string | undefined,
  lang: "en" | "zh-CN",
  detail?: string,
): string {
  const c = (code || "").trim() || "operation_failed";
  const resolved = resolveError(c, lang);
  const cleanDetail = normalizeErrorDetail(detail);
  if (!cleanDetail || cleanDetail === resolved.message || cleanDetail === c) {
    return resolved.message;
  }
  return lang === "en" ? `${resolved.message} (${cleanDetail})` : `${resolved.message}（${cleanDetail}）`;
}

/** 统一输出「渠道 · 模型」标签（DeepL 显示「渠道 · DeepL」）。 */
export function formatChannelModelLabel(
  channelLabel: string | undefined,
  model: string | undefined,
  en: boolean,
  kind?: ChannelKind,
): string {
  const ch = (channelLabel || "").trim() || (en ? "Channel" : "渠道");
  if (kind === "deepl") return `${ch} · DeepL`;
  const m = (model || "").trim();
  return m ? `${ch} · ${m}` : ch;
}

/** 生成渠道抽屉底栏的紧凑测试结果文案（省略「渠道 · 模型」前缀）与完整 tooltip。 */
export function formatDrawerTestResult(input: {
  testing?: boolean;
  cancelled?: boolean;
  result?: { ok: boolean; latency_ms: number; protocol?: string; error?: string; detail?: string };
  targetLabel: string;
  protocolName?: string;
  lang: "en" | "zh-CN";
}): DrawerTestResultText | null {
  const { testing, cancelled, result, targetLabel, protocolName, lang } = input;
  const en = lang === "en";
  if (testing) {
    return {
      text: en ? "Testing…" : "正在测试…",
      title: en ? `Testing ${targetLabel}…` : `正在测试 ${targetLabel}…`,
    };
  }
  if (cancelled) {
    return {
      text: en ? "Test cancelled" : "已取消测试",
      title: en ? "Test cancelled" : "已取消测试",
    };
  }
  if (!result) return null;
  if (result.ok) {
    const compact = `${en ? "Works" : "可用"} · ${result.latency_ms} ms${protocolName ? ` · ${protocolName}` : ""}`;
    return {
      text: compact,
      title: `${targetLabel}：${compact}`,
    };
  }
  const fullError = probeErrorMessage(result.error, lang, result.detail);
  const shortReason = (result.error ? resolveError(result.error, lang).message : "").trim();
  const compactReason = shortReason ? shortReason.split(/[，。,；;]|\.\s+|\.$/)[0].trim() : "";
  const text = compactReason
    ? `${en ? "Test failed" : "测试未通过"}${en ? `: ${compactReason}` : `：${compactReason}`}`
    : en
      ? "Test failed"
      : "测试未通过";
  return {
    text,
    title: `${targetLabel}：${fullError || (en ? "Test failed" : "测试未通过")}`,
  };
}

/** 根据测试结果生成与列表行内「测试」一致的反馈对象。 */
export function buildTestRowFeedback(
  ch: Pick<ChannelView, "label" | "model" | "kind">,
  outcome: SessionTestOutcome,
  lang: "en" | "zh-CN",
): ChannelRowFeedback {
  const en = lang === "en";
  const target = formatChannelModelLabel(ch.label, outcome.model ?? ch.model, en, ch.kind);
  if (outcome.ok) {
    return {
      tone: "ok",
      text: `${target}：${en ? "Works" : "可用"} · ${outcome.latency_ms} ms${outcome.sample ? ` ·「${outcome.sample}」` : ""}`,
      at: outcome.at,
    };
  }
  const msg = probeErrorMessage(outcome.error, lang, outcome.detail);
  return {
    tone: classifyChannelErrorTone(outcome.error),
    text: `${target}：${msg}`,
    detail: normalizeErrorDetail(outcome.detail) || msg,
    at: outcome.at,
  };
}

/** 将抽屉保存时携带的最近一次测试结果回写到列表行 tests 与 rowFeedback 状态。 */
export function applySavedChannelTest(
  prev: {
    tests: Record<string, SessionTestOutcome>;
    rowFeedback: Record<string, ChannelRowFeedback>;
  },
  saved: ChannelView,
  outcome: SessionTestOutcome | undefined,
  lang: "en" | "zh-CN",
): {
  tests: Record<string, SessionTestOutcome>;
  rowFeedback: Record<string, ChannelRowFeedback>;
} {
  if (!outcome) return prev;
  const savedModel = saved.kind === "deepl" ? "" : (saved.model || "").trim();
  const testedModel = saved.kind === "deepl" ? "" : (outcome.model ?? saved.model ?? "").trim();
  if (savedModel !== testedModel) return prev;
  return {
    tests: { ...prev.tests, [saved.id]: outcome },
    rowFeedback: {
      ...prev.rowFeedback,
      [saved.id]: buildTestRowFeedback(saved, outcome, lang),
    },
  };
}

const ADAPTATION_LABELS: Record<string, { zh: string; en: string }> = {
  omit_temperature: {
    zh: "该模型不支持自定义温度，已自动省略",
    en: "Custom temperature is unsupported and omitted automatically",
  },
  max_completion_tokens: {
    zh: "已自动改用 max_completion_tokens",
    en: "Switched to max_completion_tokens automatically",
  },
  omit_thinking: {
    zh: "该模型不支持思考开关参数，已自动省略",
    en: "Thinking toggle parameter is unsupported and omitted automatically",
  },
  thinking_level: {
    zh: "已自动改用 thinkingLevel 参数",
    en: "Switched to thinkingLevel automatically",
  },
};

/** 模型条目 adaptations 字段的一行灰字说明。 */
export function formatAdaptationNote(adaptations: string[] | undefined, en: boolean): string {
  if (!adaptations || adaptations.length === 0) return "";
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const raw of adaptations) {
    const key = raw.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const meta = ADAPTATION_LABELS[key];
    parts.push(meta ? (en ? meta.en : meta.zh) : key);
  }
  if (!parts.length) return "";
  return en ? `Auto-adapted: ${parts.join("; ")}` : `已自动适配：${parts.join("；")}`;
}

/** 合并并去重两个 adaptations 列表。 */
export function mergeAdaptations(existing?: string[], added?: string[]): string[] | undefined {
  if (!existing?.length && !added?.length) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...(existing || []), ...(added || [])]) {
    const v = raw.trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out.length ? out : undefined;
}
