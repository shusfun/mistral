// 路由与侧栏导航定义（纯函数；管理页已由 Berth 原生页接管，此处仅保留二阶段待迁 3 个回退页）。
import { t, type ManagerLocale } from "./i18n";
import type { NavBadgesResult, NavBadgeTone } from "./nav-badges";
import type { RouteId } from "./types";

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

export function buildNavGroups(locale: ManagerLocale, badges: NavBadgesResult): NavGroup[] {
  const en = locale === "en-US";
  return [
    {
      label: en ? "Fallback workbench" : "二阶段回退工作台",
      items: [
        { id: "translate", label: t(locale, "navTranslate") },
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
        },
      ],
    },
  ];
}
