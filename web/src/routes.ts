// 路由旧 ID 重定向与导航分组定义（单一真源，纯函数无 DOM 依赖）。
import { t, type ManagerLocale } from "./i18n";
import type { NavBadgesResult, NavBadgeTone } from "./nav-badges";
import type { RouteId } from "./types";

export const LEGACY_ROUTE_REDIRECTS: Readonly<Record<string, { route: RouteId; subPath: string }>> = {
  instances: { route: "local-models", subPath: "instances" },
  models: { route: "local-models", subPath: "models" },
  device: { route: "local-models", subPath: "runtime" },
  activity: { route: "tasks", subPath: "" },
  updates: { route: "settings", subPath: "" },
};

/**
 * 将旧版 hash 重定向到新路由（保留子路径，如 `#instances/abc` -> `#local-models/instances/abc`）。
 * 非旧 id 返回 null。
 */
export function redirectLegacyHash(hash: string): string | null {
  const raw = (hash || "").replace(/^#/, "");
  if (!raw) return null;
  const qIdx = raw.indexOf("?");
  const pathPart = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).trim();
  const queryPart = qIdx >= 0 ? raw.slice(qIdx) : "";
  if (!pathPart || pathPart.startsWith("exchange=")) return null;

  const [first, ...rest] = pathPart.split("/");
  if (!first || !(first in LEGACY_ROUTE_REDIRECTS)) return null;

  const target = LEGACY_ROUTE_REDIRECTS[first];
  const extra = rest.filter(Boolean).join("/");
  const segments = [target.route, target.subPath, extra].filter(Boolean);
  return `#${segments.join("/")}${queryPart}`;
}

export interface NavItem {
  id: RouteId;
  label: string;
  badge?: number;
  badgeLabel?: string;
  tone?: NavBadgeTone;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

/** 构造侧栏 3 组 8 项主导航（设置与待审批固定在底部区）。 */
export function buildNavGroups(locale: ManagerLocale, badges: NavBadgesResult): NavGroup[] {
  const en = locale === "en-US";
  return [
    {
      label: en ? "Workbench" : "工作台",
      items: [
        { id: "overview", label: t(locale, "navOverview") },
        { id: "translate", label: t(locale, "navTranslate") },
      ],
    },
    {
      label: en ? "Translation engine" : "翻译引擎",
      items: [
        {
          id: "channels",
          label: t(locale, "navChannels"),
          badge: badges.channels?.count,
          badgeLabel: badges.channels?.label,
          tone: badges.channels?.tone,
        },
        {
          id: "local-models",
          label: t(locale, "navLocalModels"),
          badge: badges["local-models"]?.count,
          badgeLabel: badges["local-models"]?.label,
          tone: badges["local-models"]?.tone,
        },
        {
          id: "glossary",
          label: t(locale, "navGlossary"),
          badge: badges.glossary?.count,
          tone: badges.glossary?.tone,
        },
      ],
    },
    {
      label: en ? "System" : "系统",
      items: [
        { id: "connection", label: t(locale, "navConnection") },
        { id: "cache", label: t(locale, "navCache") },
        { id: "tasks", label: t(locale, "navTasks"), badge: badges.tasks },
      ],
    },
  ];
}
