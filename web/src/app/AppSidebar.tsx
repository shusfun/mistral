import type { RefObject } from "preact";
import {
  Button,
  IconBookOpen,
  IconBox,
  IconTranslate,
} from "@shared/design-system";
import { Brand } from "../components/Brand";
import { t, toUiLang, type ManagerLocale } from "../i18n";
import type { NavGroup } from "../routes";
import { resolveRouteDegradation } from "../route-degradation";
import type { RouteId, StatusResponse } from "../types";
import { StatusDot } from "../ui/primitives";

function navIcon(id: RouteId) {
  switch (id) {
    case "translate":
      return <IconTranslate size={16} />;
    case "local-models":
      return <IconBox size={16} />;
    case "glossary":
      return <IconBookOpen size={16} />;
  }
}

export function AppSidebar({
  locale,
  data,
  needsAuth,
  initialLoading,
  isRail,
  navRef,
  navGroups,
  currentRoute,
  onNavigate,
}: {
  locale: ManagerLocale;
  data: StatusResponse | null;
  needsAuth: boolean;
  initialLoading: boolean;
  isRail: boolean;
  navRef: RefObject<HTMLElement | null>;
  navGroups: NavGroup[];
  currentRoute: RouteId;
  onNavigate: (route: RouteId) => void;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const versionLabel = data?.version ? `v${data.version.replace(/^v/, "")}` : "";

  const statusText =
    data && !needsAuth
      ? t(locale, "connected")
      : initialLoading
        ? t(locale, "connecting")
        : t(locale, "unauthorized");

  const degradation =
    data && !needsAuth
      ? resolveRouteDegradation({
          routeOrder: data.route_order || [],
          channels: data.channels || [],
          health: data.route_health || {},
          localLabel: en ? "Local model" : "本地模型",
        })
      : null;

  const routeAlert =
    degradation === null
      ? null
      : degradation.primary === null || degradation.serving === null
        ? {
            tone: "fault" as const,
            label: en ? "No available channel" : "无可用渠道",
          }
        : degradation.problem !== null
          ? {
              tone: "attention" as const,
              label: en ? "Primary channel down" : "主渠道故障",
            }
          : null;

  const headStatusLabel = routeAlert ? `${statusText} · ${routeAlert.label}` : statusText;

  return (
    <aside
      class="mg-sidebar"
      data-rail={isRail ? "true" : undefined}
      data-route-alert={routeAlert ? routeAlert.tone : undefined}
    >
      <div class="mg-sidebar-head">
        <Brand />
        <span
          class="mg-sidebar-status"
          role="status"
          aria-label={headStatusLabel}
          title={headStatusLabel}
        >
          <StatusDot tone={data && !needsAuth ? "ok" : initialLoading ? "busy" : "warn"}>
            {statusText}
          </StatusDot>
        </span>
      </div>
      {routeAlert ? (
        <div
          class="mg-sidebar-degradation"
          data-tone={routeAlert.tone}
          title={`${statusText} · ${routeAlert.label}`}
          role="status"
        >
          <span class="mg-sidebar-degradation-dot" aria-hidden="true" />
          <span class="mg-sidebar-degradation-text">{routeAlert.label}</span>
        </div>
      ) : null}

      <nav ref={navRef} class="mg-nav" aria-label={en ? "Sections" : "页面导航"}>
        {navGroups.map((group, gi) => (
          <div key={gi} class="mg-nav-group-block" role="group" aria-label={group.label}>
            <div class="mg-nav-group">{group.label}</div>
            {group.items.map((item) => (
              <Button
                key={item.id}
                variant="ghost"
                class="mg-nav-btn"
                title={item.label}
                aria-label={item.label}
                aria-current={currentRoute === item.id ? "page" : undefined}
                onClick={() => onNavigate(item.id)}
              >
                <span class="mg-nav-btn-label">
                  {navIcon(item.id)}
                  <span class="mg-nav-text">{item.label}</span>
                </span>
                {item.badgeLabel || (item.badge && item.badge > 0) ? (
                  <span class="mg-nav-count" data-tone={item.tone}>
                    {item.badgeLabel ?? item.badge}
                  </span>
                ) : null}
              </Button>
            ))}
          </div>
        ))}
      </nav>

      <div class="mg-sidebar-foot">
        <div class="mg-foot-meta">
          <span class="mg-foot-version" title={versionLabel}>
            <span class="mg-foot-version-text">{versionLabel}</span>
          </span>
        </div>
      </div>
    </aside>
  );
}
