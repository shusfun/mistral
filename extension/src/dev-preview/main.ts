import { emitToPage, installChromeMock, params, sleep } from "./chrome-mock";
import { DEFAULT_UI_LANG } from "../inpage/errors-lite";
import { DEFAULT_LOCAL_URL } from "../types";
import {
  ARTICLE_HTML,
  HOST_CSS,
  ROUTES,
  buildSamplePdf,
  managerStatusFor,
  planFor,
  pseudoTranslate,
  traceEvents,
} from "./fixtures";

const view = params.get("view") || "options";
const theme = params.get("theme") || "light";
const state = params.get("state") || "paired";
const stage = params.get("stage") || "done";
const locale = params.get("lang") === "en" ? "en" : DEFAULT_UI_LANG;

const settings = {
  localUrl: DEFAULT_LOCAL_URL,
  mode: (params.get("mode") as "bilingual" | "chinese") || "bilingual",
  targetLang: "zh-CN",
  translateAttributes: true,
  paired:
    state !== "unpaired" &&
    state !== "pairing" &&
    state !== "rejected" &&
    state !== "expired",
  "ui.theme": theme,
  "ui.locale": locale,
  "ui.progressVisible": true,
  sites: { "https://example.com": true },
  siteRules: {
    "https://example.com": {
      mode: "auto",
      display: "bilingual",
      routing: "local-first",
    },
    "https://docs.python.org": {
      mode: "never",
      routing: "cloud-only",
      skipSelector: ".code-viewer",
    },
  },
};

installChromeMock({
  PRIVATE: () => settings,
  PUBLIC: () => ({
    ...settings,
    auto: view === "inpage",
    never: false,
    siteRule: null,
    progressVisible: true,
    theme: params.get("overlayTheme") || "system",
    locale,
    translationStyle: null,
  }),
  MANAGER_STATUS: () => managerStatusFor(state),
  PAIR_REQUEST: () => ({
    requestId: "req-preview",
    code: "482913",
    status: "pending",
  }),
  PAIR_POLL: () => {
    if (state === "expired") {
      throw new Error("pairing_not_found");
    }
    return {
      status: state === "rejected" ? "rejected" : "pending",
    };
  },
  TRACE_READ: () => ({
    events: traceEvents(),
    hasMore: false,
    stats: {
      pending: 0,
      flushes: 12,
      dropped: 0,
      diagnosticSubmittedBytes: 18432,
    },
  }),
  LEGACY_CACHE_STATUS: () => ({
    hasOpfsCache: false,
    opfsBytes: 0,
    legacyStorageKeys: [],
  }),
  LOOKUP: (m) => {
    const sources: string[] = m.sources;
    const plans = sources.map((s) => planFor(s, stage));
    return {
      translations: plans.map((p, i) =>
        p.kind === "cache" ? pseudoTranslate(sources[i]) : null,
      ),
      sources: plans.map((p) => (p.kind === "cache" ? p.sourceKind : "")),
      hits: plans.filter((p) => p.kind === "cache").length,
      runtime_state: "ready",
    };
  },
  TRANSLATE_STREAM: async (m) => {
    if (state === "error") {
      emitToPage({
        type: "STREAM_EVENT",
        streamId: m.streamId,
        event: {
          type: "segment",
          index: 0,
          error: "cloud_key_required",
        },
      });
      return { ok: true, streamId: m.streamId };
    }
    const jobs = (m.segments as { index: number; source: string }[]).map(
      async (seg) => {
        const plan = planFor(seg.source, stage);
        if (plan.kind === "cache") return;
        await sleep(plan.delay);
        const event =
          plan.kind === "error"
            ? { type: "segment", index: seg.index, error: plan.code }
            : plan.kind === "slow"
              ? {
                  type: "segment",
                  index: seg.index,
                  translation: pseudoTranslate(seg.source),
                  channel: "local",
                  route_id: "local",
                  route_label: "本地模型",
                  model: "Hunyuan-MT-7B",
                }
              : {
                  type: "segment",
                  index: seg.index,
                  translation: pseudoTranslate(seg.source),
                  channel: plan.channel,
                  route_id: plan.route,
                  route_label: plan.routeLabel,
                  model: plan.model,
                };
        emitToPage({ type: "STREAM_EVENT", streamId: m.streamId, event });
      },
    );
    await Promise.all(jobs);
    return { ok: true, streamId: m.streamId };
  },
  TRANSLATE: async (m) => {
    await sleep(300);
    const sources: string[] = m.sources;
    return {
      translations: sources.map((s, i) =>
        i === 2 ? null : pseudoTranslate(s),
      ),
      channels: sources.map((_, i) => (i % 2 ? "cloud" : "local")),
      routes: sources.map((_, i) => (i % 2 ? ROUTES[1] : ROUTES[0])),
      errors: sources.map((_, i) => (i === 2 ? "TIMEOUT" : undefined)),
    };
  },
});

async function boot() {
  if (theme === "dark" || theme === "light") {
    document.documentElement.dataset.theme = theme;
  }
  if (view === "options") {
    if (params.get("section")) location.hash = params.get("section")!;
    await import("../options");
    if (state === "pairing" || state === "rejected" || state === "expired") {
      for (let i = 0; i < 40; i++) {
        await sleep(100);
        const btn = [...document.querySelectorAll("button")].find((b) =>
          /配对|Pair/.test(b.textContent || ""),
        );
        if (btn && !btn.disabled) {
          btn.click();
          break;
        }
      }
    }
    return;
  }
  if (view === "revision") {
    const { createInPageOverlay } = await import("../inpage/overlay");
    document.documentElement.dataset.theme = theme;
    document.body.style.cssText =
      theme === "dark"
        ? "margin:0;background:#0f1115;color:#d6d9de;min-height:100vh;"
        : "margin:0;background:#fbfaf7;color:#1f2328;min-height:100vh;";
    const ov = createInPageOverlay(
      { theme, locale, progressVisible: false, isTopFrame: true },
      {
        onOpenSettings: () => {},
        onSavePosition: () => {},
        onSaveRevision: async () => {},
        onAreaSelected: () => {},
      },
    );
    const segs = Number(params.get("segs") || "3");
    const revSource =
      segs >= 6
        ? "__QY0__First section __QY1__second link __QY2__third phrase __QY3__fourth clause __QY4__fifth detail __QY5__ending note."
        : "__QY0__Read more in __QY1__the error handling guide__QY2__ or release notes.";
    const revTrans =
      segs >= 6
        ? "__QY0__第一段内容 __QY1__第二个链接 __QY2__第三处短语 __QY3__第四个子句 __QY4__第五项细节 __QY5__结尾说明。"
        : "__QY0__更多内容见 __QY1__错误处理指南__QY2__ 或发布说明。";
    ov.showRevisionEditor({
      rect: new DOMRect(120, 60, 420, 32),
      source: revSource,
      initialTranslation: revTrans,
    });
    return;
  }
  if (view === "pdf") {
    await import("../pdf-app/main");
    if (params.get("loaded") !== "0") {
      for (let i = 0; i < 40; i++) {
        await sleep(100);
        const input =
          document.querySelector<HTMLInputElement>('input[type="file"]');
        if (!input) continue;
        const dt = new DataTransfer();
        dt.items.add(
          new File([buildSamplePdf()], "calm-interfaces.pdf", {
            type: "application/pdf",
          }),
        );
        input.files = dt.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
        break;
      }
    }
    return;
  }
  // In-page: render a host article, then run the real content script against it.
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.lang = "en";
  const host = params.get("host") || "light";
  const style = document.createElement("style");
  style.textContent = HOST_CSS[host] || HOST_CSS.light;
  document.head.append(style);
  document.getElementById("app")!.outerHTML = ARTICLE_HTML;
  await import("../content");
}

void boot();
