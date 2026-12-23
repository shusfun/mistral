// Where a rendered translation came from. Shown only in hover details, never inline.

export type OriginKind =
  | "cache"
  | "cache_fallback"
  | "revision"
  | "pack"
  | "term"
  | "verbatim"
  | "memory"
  | "model";

export interface TranslationOrigin {
  kind: OriginKind;
  channel?: "local" | "cloud";
  routeId?: string;
  routeLabel?: string;
  model?: string;
}

export interface SegmentOriginFields {
  channel?: string;
  route_id?: string;
  route_label?: string;
  model?: string;
  source_kind?: string;
}

function cacheOrigin(sourceKind: string): TranslationOrigin | undefined {
  if (sourceKind === "user") return { kind: "revision" };
  if (sourceKind.startsWith("pack:")) return { kind: "pack" };
  if (sourceKind === "term") return { kind: "term" };
  if (sourceKind === "verbatim") return { kind: "verbatim" };
  if (sourceKind === "cache_fallback") return { kind: "cache_fallback" };
  if (sourceKind === "local-cache") return { kind: "cache", channel: "local" };
  if (sourceKind === "cloud-cache") return { kind: "cache", channel: "cloud" };
  if (sourceKind === "cache") return { kind: "cache" };
  return undefined;
}

// Lookup answers carry one provenance string per item; "miss" and "" mean nothing was found.
export function originFromLookupSource(
  source: string | undefined,
): TranslationOrigin {
  return cacheOrigin(source || "") || { kind: "cache" };
}

export function originFromSegment(ev: SegmentOriginFields): TranslationOrigin {
  if (ev.channel === "cache" || ev.source_kind) {
    const hit = cacheOrigin(ev.source_kind || "");
    if (hit) return hit;
    if (ev.channel === "cache") return { kind: "cache" };
  }
  const routeId = ev.route_id || (ev.channel === "local" ? "local" : undefined);
  return {
    kind: "model",
    channel: routeId === "local" || ev.channel === "local" ? "local" : "cloud",
    routeId,
    routeLabel: ev.route_label || undefined,
    model: ev.model || undefined,
  };
}

export interface OriginText {
  // Short label next to the status dot, e.g. "来自缓存" / "Sub2API".
  title: string;
  // Secondary detail, e.g. the model id.
  detail?: string;
  tone: "neutral" | "accent" | "warning";
}

export function describeOrigin(
  origin: TranslationOrigin | undefined,
  lang: "zh-CN" | "en",
): OriginText | undefined {
  if (!origin) return undefined;
  const en = lang === "en";
  switch (origin.kind) {
    case "cache":
      return {
        title: en ? "From cache" : "来自缓存",
        detail:
          origin.channel === "local"
            ? en
              ? "Local model result"
              : "本地模型的译文"
            : origin.channel === "cloud"
              ? en
                ? "Cloud route result"
                : "云端渠道的译文"
              : undefined,
        tone: "neutral",
      };
    case "cache_fallback":
      return {
        title: en ? "From cache · other route" : "来自缓存 · 其他路由",
        detail: en
          ? "No hit for the current route; reused another model's result"
          : "当前路由未命中，复用了其他模型的译文",
        tone: "warning",
      };
    case "revision":
      return { title: en ? "Your revision" : "你的修订", tone: "accent" };
    case "pack":
      return { title: en ? "Dictionary pack" : "词库包", tone: "neutral" };
    case "term":
      return {
        title: en ? "Kept as written" : "术语保持原文",
        tone: "neutral",
      };
    case "verbatim":
      return {
        title: en ? "Code" : "代码",
        tone: "neutral",
      };
    case "memory":
      return {
        title: en ? "Translated on this page" : "本页已译",
        tone: "neutral",
      };
    case "model": {
      const route =
        origin.routeLabel ||
        (origin.routeId === "local" || origin.channel === "local"
          ? en
            ? "Local model"
            : "本地模型"
          : en
            ? "Cloud route"
            : "云端渠道");
      return { title: route, detail: origin.model, tone: "neutral" };
    }
  }
}

// Text without the placeholder tokens the page sends to the manager.
export function displaySource(source: string): string {
  return source
    .replace(/__QY\d+__/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
