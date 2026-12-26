import {
  buildTempNeverSiteFeedback,
  isInjectablePageUrl,
  shouldAllowNeverSiteTranslate,
  type ActionFeedback,
} from "./action-feedback";
import { normalizeSiteRules } from "./background-menus";
import { newTrace } from "./trace";
import { requireValue, type Trace, type TraceEvent } from "./types";

const TAB_BADGE_TIMER_CAP = 100;
const tabBadgeTimers = new Map<number, ReturnType<typeof setTimeout>>();

export function clearTabActionBadge(tabId: number) {
  const prev = tabBadgeTimers.get(tabId);
  if (prev !== undefined) {
    clearTimeout(prev);
    tabBadgeTimers.delete(tabId);
  }
}

async function isEnglishUi(): Promise<boolean> {
  try {
    const stored = await chrome.storage.local.get("ui.locale");
    return String(
      stored["ui.locale"] || chrome.i18n?.getUILanguage?.() || "",
    ).startsWith("en");
  } catch {
    return false;
  }
}

export async function showTabActionFeedback(
  tabId: number,
  feedback: ActionFeedback,
) {
  if (!chrome.action) return;
  const en = await isEnglishUi();
  const title = en ? feedback.enTitle : feedback.zhTitle;
  const defaultTitle = en ? "Qingyi" : "轻译";
  clearTabActionBadge(tabId);
  if (tabBadgeTimers.size >= TAB_BADGE_TIMER_CAP) {
    const oldest = tabBadgeTimers.keys().next().value;
    if (oldest !== undefined) clearTabActionBadge(oldest);
  }
  void chrome.action
    .setBadgeBackgroundColor({ tabId, color: feedback.badgeColor })
    .catch(() => {});
  void chrome.action
    .setBadgeText({ tabId, text: feedback.badgeText })
    .catch(() => {});
  void chrome.action.setTitle({ tabId, title }).catch(() => {});
  const timer = setTimeout(() => {
    tabBadgeTimers.delete(tabId);
    void chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
    void chrome.action
      .setTitle({ tabId, title: defaultTitle })
      .catch(() => {});
  }, feedback.durationMs);
  tabBadgeTimers.set(tabId, timer);
}

export async function activateTab(
  tab: number,
  command: string,
  mode: string | undefined,
  opts: { userInitiated?: boolean } | undefined,
  record: (t: Trace, event: string, fields?: Partial<TraceEvent>) => void,
) {
  const trace = newTrace();
  record(trace, "control.start", { outcome: "started", resourceId: command });
  let tempNeverSiteOverride = false;
  try {
    const tabInfo = await chrome.tabs.get(tab).catch(() => undefined);
    if (tabInfo?.url?.startsWith("file:")) {
      const allowed = await chrome.extension
        ?.isAllowedFileSchemeAccess?.()
        .catch(() => false);
      if (!allowed) {
        await chrome.tabs.create({
          url: chrome.runtime.getURL("options.html#reading-file-access"),
          active: true,
        });
        throw new Error("FILE_ACCESS_REQUIRED");
      }
    } else if (tabInfo?.url && !isInjectablePageUrl(tabInfo.url)) {
      throw new Error("WEB_PAGE_REQUIRED");
    }
    if (tabInfo?.url && /^https?:/.test(tabInfo.url)) {
      const dom = new URL(tabInfo.url).origin;
      const d = await chrome.storage.local.get(["sites", "site.rules"]);
      const rules = normalizeSiteRules(d.sites, d["site.rules"]);
      if (rules[dom]?.mode === "never" && command === "translate") {
        if (!shouldAllowNeverSiteTranslate(opts)) {
          return;
        }
        tempNeverSiteOverride = true;
      }
    }
    await chrome.scripting.executeScript({
      target: { tabId: tab, frameIds: [0] },
      files: ["shadow-hook.js"],
      world: "MAIN",
    });
    await chrome.scripting.executeScript({
      target: { tabId: tab, frameIds: [0] },
      files: ["content.js"],
    });
    await chrome.scripting
      .executeScript({
        target: { tabId: tab, allFrames: true },
        files: ["content.js"],
      })
      .catch(() => {});
    const response = await chrome.tabs.sendMessage(
      tab,
      { type: "CONTROL", command, mode, trace },
      { frameId: 0 },
    );
    if (tempNeverSiteOverride) {
      await showTabActionFeedback(tab, buildTempNeverSiteFeedback());
      void chrome.tabs
        .sendMessage(
          tab,
          { type: "CONTROL", command: "notify-temp-never" },
          { frameId: 0 },
        )
        .catch(() => {});
    }
    const frames = await chrome.webNavigation
      .getAllFrames({ tabId: tab })
      .catch(() => []);
    for (const frame of frames || []) {
      if (frame.frameId) {
        void chrome.tabs
          .sendMessage(
            tab,
            { type: "CONTROL", command, mode, trace },
            { frameId: frame.frameId },
          )
          .catch(() => {});
      }
    }
    record(trace, "control.end", {
      outcome: response?.ok ? "success" : "failed",
      resourceId: command,
    });
    requireValue(response?.ok, "PAGE_CONTROL_FAILED");
  } catch (e) {
    record(trace, "control.end", {
      outcome: "failed",
      resourceId: command,
      reason:
        e instanceof Error && /^[A-Z0-9_]+$/.test(e.message)
          ? e.message
          : "PAGE_CONTROL_FAILED",
    });
    throw e;
  }
}
