// Pure classification helpers for browser action/shortcut/context-menu feedback.

export interface ActionFeedback {
  code: string;
  badgeText: string;
  badgeColor: string;
  zhTitle: string;
  enTitle: string;
  durationMs: number;
}

const RESTRICTED_URL_RE =
  /^(chrome|edge|about|chrome-extension|moz-extension|view-source|devtools|brave|opera|vivaldi):/i;

const WEBSTORE_RE =
  /^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com|microsoftedge\.microsoft\.com\/addons|addons\.mozilla\.org)(\/|$)/i;

export function isInjectablePageUrl(url?: string | null): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (RESTRICTED_URL_RE.test(trimmed)) return false;
  if (WEBSTORE_RE.test(trimmed)) return false;
  return /^(https?|file):/i.test(trimmed);
}

export function classifyActivationError(
  err: unknown,
  url?: string | null,
): ActionFeedback {
  const raw = err instanceof Error ? err.message : String(err || "");
  if (raw === "FILE_ACCESS_REQUIRED") {
    return {
      code: "FILE_ACCESS_REQUIRED",
      badgeText: "!",
      badgeColor: "#c2410c",
      zhTitle: "轻译：请先在扩展详情开启「允许访问文件网址」",
      enTitle: "Qingyi: Enable 'Allow access to file URLs' in extension settings",
      durationMs: 7000,
    };
  }
  if (raw === "SITE_PERMISSION_REQUIRED") {
    return {
      code: "SITE_PERMISSION_REQUIRED",
      badgeText: "!",
      badgeColor: "#c2410c",
      zhTitle: "轻译：未获得该网站访问权限",
      enTitle: "Qingyi: Site permission was not granted",
      durationMs: 6000,
    };
  }
  if (
    raw === "WEB_PAGE_REQUIRED" ||
    (url !== undefined && !isInjectablePageUrl(url)) ||
    /Cannot access (a )?chrome|Cannot access contents of|extensions gallery cannot be scripted|blocked/i.test(
      raw,
    )
  ) {
    return {
      code: "PAGE_RESTRICTED",
      badgeText: "!",
      badgeColor: "#dc2626",
      zhTitle: "轻译：当前页面不允许扩展运行",
      enTitle: "Qingyi: Extensions cannot run on this page",
      durationMs: 6000,
    };
  }
  if (
    /Receiving end does not exist|Could not establish connection|No frame with id/i.test(
      raw,
    )
  ) {
    return {
      code: "PAGE_MESSAGE_FAILED",
      badgeText: "!",
      badgeColor: "#dc2626",
      zhTitle: "轻译：无法连接当前页面，请刷新后重试",
      enTitle: "Qingyi: Could not reach this page. Refresh and try again.",
      durationMs: 6000,
    };
  }
  return {
    code: raw || "PAGE_CONTROL_FAILED",
    badgeText: "!",
    badgeColor: "#dc2626",
    zhTitle: "轻译：操作未能执行，请刷新页面后重试",
    enTitle: "Qingyi: Action failed. Refresh the page and try again.",
    durationMs: 6000,
  };
}

export function buildTempNeverSiteFeedback(): ActionFeedback {
  return {
    code: "NEVER_SITE_TEMP_OVERRIDE",
    badgeText: "临时",
    badgeColor: "#b45309",
    zhTitle: "轻译：已临时翻译此页面（仍保持「永不翻译」规则）",
    enTitle: "Qingyi: Temporarily translating this page (site rule remains 'Never')",
    durationMs: 5000,
  };
}

export function shouldAllowNeverSiteTranslate(opts?: {
  userInitiated?: boolean;
}): boolean {
  return Boolean(opts?.userInitiated);
}
