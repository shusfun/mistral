import type { RefObject } from "preact";
import {
  Button,
  IconBookOpen,
  IconBox,
  IconDatabase,
  IconLayoutGrid,
  IconListChecks,
  IconSettings,
  IconTerminal,
  IconTranslate,
  confirmAction,
  runTracked,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../api";
import { Brand } from "../components/Brand";
import { t, toUiLang, type ManagerLocale } from "../i18n";
import type { NavGroup } from "../routes";
import { resolveRouteDegradation } from "../route-degradation";
import type { RouteId, StatusResponse } from "../types";
import { IconPower, IconRoute, IconShield } from "../ui/icons";
import { IconButton, StatusDot } from "../ui/primitives";

function navIcon(id: RouteId) {
  switch (id) {
    case "overview":
      return <IconLayoutGrid size={16} />;
    case "translate":
      return <IconTranslate size={16} />;
    case "channels":
      return <IconRoute size={16} />;
    case "local-models":
      return <IconBox size={16} />;
    case "glossary":
      return <IconBookOpen size={16} />;
    case "connection":
      return <IconTerminal size={16} />;
    case "cache":
      return <IconDatabase size={16} />;
    case "tasks":
      return <IconListChecks size={16} />;
    case "settings":
      return <IconSettings size={16} />;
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
  hasUpdateAvailable,
  onNavigate,
  onStopSession,
}: {
  locale: ManagerLocale;
  data: StatusResponse | null;
  needsAuth: boolean;
  initialLoading: boolean;
  isRail: boolean;
  navRef: RefObject<HTMLElement | null>;
  navGroups: NavGroup[];
  currentRoute: RouteId;
  hasUpdateAvailable: boolean;
  onNavigate: (route: RouteId) => void;
  onStopSession: () => void;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const handleQuitManager = async () => {
    const ok = await confirmAction({
      title: en ? "Quit mistral" : "退出 mistral",
      message: en
        ? "Stop all running models and quit mistral? Browser extensions and T3 PowerTools will fall back to their other engines."
        : "停止所有运行中的模型并退出 mistral？浏览器扩展和 T3 PowerTools 会改用它们的其他引擎。",
      danger: true,
      confirmLabel: en ? "Quit" : "退出",
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked({ key: "updates:quit", scope: "updates-danger", lang: uiLang }, async () => {
      if (isDesktopMode) {
        await nativeCommand("quit");
      } else {
        await api("/api/v1/manager/quit", {});
      }
      onStopSession();
    });
  };

  const pendingPairings = (data?.extension?.pending_pairings || []).filter(
    (p) => p.status === "pending",
  );
  const activePendingCount = pendingPairings.length;
  const firstPendingId = pendingPairings[0]?.request_id;
  const versionLabel = data?.version ? `v${data.version.replace(/^v/, "")}` : "";
  const settingsLabel = t(locale, "navSettings");
  const pendingText = en ? "Pending" : "待审批";
  const pendingLabel = en
    ? `${activePendingCount} pending approval`
    : `${activePendingCount} 个待审批`;
  const quitLabel = en ? "Quit mistral" : "退出 mistral";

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
        <Button
          variant="ghost"
          class="mg-sidebar-degradation"
          data-tone={routeAlert.tone}
          title={`${statusText} · ${routeAlert.label}`}
          aria-label={`${statusText} · ${routeAlert.label}`}
          onClick={() => onNavigate("channels")}
        >
          <span class="mg-sidebar-degradation-dot" aria-hidden="true" />
          <span class="mg-sidebar-degradation-text">{routeAlert.label}</span>
        </Button>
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
        {activePendingCount > 0 ? (
          <Button
            variant="ghost"
            class="mg-nav-btn mg-foot-pending"
            title={pendingLabel}
            aria-label={pendingLabel}
            onClick={() => {
              window.dispatchEvent(
                new CustomEvent("mistral:review-pairing", { detail: firstPendingId }),
              );
            }}
          >
            <span class="mg-nav-btn-label">
              <IconShield size={16} />
              <span class="mg-nav-text">{pendingText}</span>
            </span>
            <span class="mg-nav-count" data-tone="attention">
              {activePendingCount}
            </span>
          </Button>
        ) : null}

        <Button
          variant="ghost"
          class="mg-nav-btn"
          title={settingsLabel}
          aria-label={settingsLabel}
          aria-current={currentRoute === "settings" ? "page" : undefined}
          onClick={() => onNavigate("settings")}
        >
          <span class="mg-nav-btn-label">
            {navIcon("settings")}
            <span class="mg-nav-text">{settingsLabel}</span>
          </span>
        </Button>

        <div class="mg-foot-meta">
          <span
            class="mg-foot-version"
            title={
              hasUpdateAvailable
                ? en
                  ? `${versionLabel} (update available)`
                  : `${versionLabel}（有新版本可用）`
                : versionLabel
            }
          >
            <span class="mg-foot-version-text">{versionLabel}</span>
            {hasUpdateAvailable ? <span class="mg-update-dot" aria-hidden="true" /> : null}
          </span>
          <span class="mg-foot-quit">
            <IconButton
              label={quitLabel}
              icon={<IconPower size={16} />}
              onClick={() => void handleQuitManager()}
            />
          </span>
        </div>
      </div>
    </aside>
  );
}
