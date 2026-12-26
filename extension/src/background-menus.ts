import {
  classifyActivationError,
  isInjectablePageUrl,
  type ActionFeedback,
} from "./action-feedback";
import { requireValue, sha256, type Config, type SiteRule } from "./types";

export function normalizeSiteRules(
  rawSites: unknown,
  rawRules: unknown,
): Record<string, SiteRule> {
  const merged: Record<string, SiteRule> = {};
  if (rawSites && typeof rawSites === "object") {
    for (const [k, v] of Object.entries(rawSites as Record<string, unknown>)) {
      if (v === true) merged[k] = { mode: "auto" };
    }
  }
  if (rawRules && typeof rawRules === "object") {
    for (const [k, v] of Object.entries(rawRules as Record<string, any>)) {
      if (v && typeof v === "object") {
        merged[k] = { ...merged[k], ...v };
      }
    }
  }
  return merged;
}

export async function registerSite(
  url: string,
  mode: "auto" | "never" | "default",
) {
  const id = "qingyi-" + (await sha256(url)).slice(0, 20);
  await chrome.scripting
    .unregisterContentScripts({ ids: [id, id + "-shadow"] })
    .catch(() => {});
  if (
    mode === "auto" &&
    (await chrome.permissions.contains({ origins: [url + "/*"] }))
  ) {
    await chrome.scripting.registerContentScripts([
      {
        id: id + "-shadow",
        matches: [url + "/*"],
        js: ["shadow-hook.js"],
        allFrames: true,
        runAt: "document_start",
        world: "MAIN",
        persistAcrossSessions: true,
      },
      {
        id,
        matches: [url + "/*"],
        js: ["content.js"],
        allFrames: true,
        runAt: "document_idle",
        persistAcrossSessions: true,
      },
    ]);
  }
}

export async function rebuildContextMenus() {
  const version = chrome.runtime.getManifest().version;
  const stored = await chrome.storage.local.get("ui.locale");
  const en = String(
    stored["ui.locale"] || chrome.i18n?.getUILanguage?.() || "",
  ).startsWith("en");

  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: "qy",
    title: en ? `Qingyi ${version}` : `轻译 ${version}`,
    contexts: ["page", "selection", "link"],
  });
  chrome.contextMenus.create({
    id: "translate-selection",
    parentId: "qy",
    title: en ? "Translate selected text" : "翻译选中文字",
    contexts: ["selection"],
  });
  for (const [id, zhTitle, enTitle] of [
    ["chinese", "译文模式", "Translated view"],
    ["bilingual", "双语对照", "Bilingual view"],
    ["original", "恢复原文", "Restore original"],
    ["pause", "暂停翻译", "Pause translation"],
  ] as const) {
    chrome.contextMenus.create({
      id,
      parentId: "qy",
      title: en ? enTitle : zhTitle,
      contexts: ["page", "selection", "link"],
    });
  }
  chrome.contextMenus.create({
    id: "sep-tools",
    parentId: "qy",
    type: "separator",
    contexts: ["page", "selection", "link"],
  });
  for (const [id, zhTitle, enTitle] of [
    ["area-select", "框选区域翻译", "Translate selected area"],
    ["edit-translation", "修正此译文", "Edit this translation"],
    ["progress", "显示本页进度", "Show page progress"],
  ] as const) {
    chrome.contextMenus.create({
      id,
      parentId: "qy",
      title: en ? enTitle : zhTitle,
      contexts: ["page", "selection", "link"],
    });
  }
  chrome.contextMenus.create({
    id: "sep-site",
    parentId: "qy",
    type: "separator",
    contexts: ["page", "selection", "link"],
  });
  chrome.contextMenus.create({
    id: "auto",
    parentId: "qy",
    title: en ? "Auto-translate this site" : "此网站自动翻译",
    contexts: ["page", "selection", "link"],
  });
  chrome.contextMenus.create({
    id: "site-menu",
    parentId: "qy",
    title: en ? "This site…" : "本站规则…",
    contexts: ["page", "selection", "link"],
  });
  for (const [id, zhTitle, enTitle] of [
    ["site-never", "永不翻译此网站", "Never translate this site"],
    ["site-article", "切换“只翻译正文”", "Toggle 'Main article only'"],
    ["site-reset", "清除本站特殊规则", "Clear site rule"],
  ] as const) {
    chrome.contextMenus.create({
      id,
      parentId: "site-menu",
      title: en ? enTitle : zhTitle,
      contexts: ["page", "selection", "link"],
    });
  }
  chrome.contextMenus.create({
    id: "open-pdf",
    parentId: "qy",
    title: en ? "Open PDF in Qingyi" : "用轻译打开 PDF",
    contexts: ["link", "page"],
  });
  chrome.contextMenus.create({
    id: "settings",
    parentId: "qy",
    title: en ? "Settings" : "设置",
    contexts: ["page", "selection", "link"],
  });
}

export interface ContextMenuClickDeps {
  openSettings: (tab?: chrome.tabs.Tab) => Promise<unknown>;
  getConfig: () => Promise<Config>;
  activate: (
    tab: number,
    command: string,
    mode?: string,
    opts?: { userInitiated?: boolean },
  ) => Promise<void>;
  showTabActionFeedback: (
    tabId: number,
    feedback: ActionFeedback,
  ) => Promise<void>;
}

export async function handleContextMenuClick(
  info: chrome.contextMenus.OnClickData,
  tab: chrome.tabs.Tab | undefined,
  deps: ContextMenuClickDeps,
) {
  try {
    const action = String(info.menuItemId);
    if (action === "settings") {
      await deps.openSettings(tab);
      return;
    }
    if (action === "open-pdf") {
      const targetUrl = info.linkUrl || info.pageUrl || tab?.url || "";
      if (targetUrl) {
        await chrome.tabs.create({
          url:
            chrome.runtime.getURL("pdf.html") +
            "?file=" +
            encodeURIComponent(targetUrl),
          active: true,
        });
      }
      return;
    }
    requireValue(tab?.id !== undefined, "WEB_PAGE_REQUIRED");
    const tabUrl = tab!.url || info.pageUrl || "";
    if (tabUrl.startsWith("file:")) {
      const allowed = await chrome.extension
        ?.isAllowedFileSchemeAccess?.()
        .catch(() => false);
      if (!allowed) {
        await chrome.tabs.create({
          url: chrome.runtime.getURL("options.html#reading"),
          active: true,
        });
        return;
      }
    } else {
      requireValue(/^https?:/.test(tabUrl), "WEB_PAGE_REQUIRED");
    }

    if (
      action === "auto" ||
      action === "site-never" ||
      action === "site-article" ||
      action === "site-reset"
    ) {
      requireValue(/^https?:/.test(tabUrl), "WEB_PAGE_REQUIRED");
      const o = new URL(tabUrl).origin;
      const d = await chrome.storage.local.get(["sites", "site.rules"]);
      const sites = { ...(d.sites || {}) };
      const rules = normalizeSiteRules(d.sites, d["site.rules"]);
      if (action === "auto") {
        requireValue(
          await chrome.permissions.request({ origins: [o + "/*"] }),
          "SITE_PERMISSION_REQUIRED",
        );
        const nextAuto = rules[o]?.mode !== "auto";
        if (nextAuto) {
          sites[o] = true;
          rules[o] = { ...rules[o], mode: "auto" };
        } else {
          delete sites[o];
          rules[o] = { ...rules[o], mode: "default" };
        }
        await chrome.storage.local.set({ sites, "site.rules": rules });
        await registerSite(o, nextAuto ? "auto" : "default");
        if (nextAuto) {
          await deps.activate(tab!.id!, "translate", (await deps.getConfig()).mode);
        }
      } else if (action === "site-never") {
        delete sites[o];
        rules[o] = { ...rules[o], mode: "never" };
        await chrome.storage.local.set({ sites, "site.rules": rules });
        await registerSite(o, "never");
        await deps.activate(tab!.id!, "original").catch(() => {});
      } else if (action === "site-article") {
        const nextArticle = !rules[o]?.articleOnly;
        rules[o] = { ...rules[o], articleOnly: nextArticle };
        await chrome.storage.local.set({ "site.rules": rules });
        await deps.activate(tab!.id!, "translate", (await deps.getConfig()).mode);
      } else if (action === "site-reset") {
        delete sites[o];
        delete rules[o];
        await chrome.storage.local.set({ sites, "site.rules": rules });
        await registerSite(o, "default");
      }
      return;
    }

    if (action === "chinese" || action === "bilingual") {
      await deps.activate(tab!.id!, "translate", action, {
        userInitiated: true,
      });
      return;
    }
    await deps.activate(tab!.id!, action, undefined, { userInitiated: true });
  } catch (e) {
    const tabUrl = tab?.url || info.pageUrl || "";
    const feedback = classifyActivationError(e, tabUrl);
    if (tab?.id !== undefined) {
      let delivered = false;
      if (isInjectablePageUrl(tabUrl)) {
        try {
          await chrome.tabs.sendMessage(
            tab.id,
            {
              type: "CONTROL",
              command: "notify-error",
              code: e instanceof Error ? e.message : "FAILED",
            },
            { frameId: 0 },
          );
          delivered = true;
        } catch {
          delivered = false;
        }
      }
      if (!delivered) {
        await deps.showTabActionFeedback(tab.id, feedback);
      }
    }
  }
}
