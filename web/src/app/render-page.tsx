import type { ManagerLocale } from "../i18n";
import { ActivityPage } from "../pages/ActivityPage";
import { CachePage } from "../pages/CachePage";
import { ChannelsPage } from "../pages/ChannelsPage";
import { ConnectionPage } from "../pages/ConnectionPage";
import { DeploymentsPage } from "../pages/DeploymentsPage";
import { DevicePage } from "../pages/DevicePage";
import { ModelsPage } from "../pages/ModelsPage";
import { OverviewPage } from "../pages/OverviewPage";
import { SettingsPage, type UpdateCheckView } from "../pages/SettingsPage";
import { TranslatePage } from "../pages/TranslatePage";
import type {
  CatalogAsset,
  DeviceInfoResponse,
  LiveSnapshot,
  RouteId,
  StatusResponse,
} from "../types";
import type { DeviceDetectState } from "./use-status-session";

export interface RenderPageContext {
  data: StatusResponse;
  live: LiveSnapshot | null;
  sseConnected: boolean;
  locale: ManagerLocale;
  routeState: { route: RouteId; subPath: string };
  installedModels: CatalogAsset[];
  deviceInfo: DeviceInfoResponse | null;
  deviceDetectState: DeviceDetectState;
  themePreview: "system" | "light" | "dark" | null;
  trayUpdateCheck: { result?: UpdateCheckView; error?: string } | null;
  pendingScreenshot: { src: string; trace?: string } | null;
  onClearPendingScreenshot: () => void;
  onRefreshStatus: (trace?: string) => Promise<StatusResponse | null>;
  onRefreshModels: (trace?: string) => Promise<void>;
  onDetectDevice: (options?: { silent?: boolean }) => Promise<void>;
  onRefreshSettings: (trace?: string) => Promise<void>;
  onLocaleSaved: (loc: ManagerLocale) => void;
  onThemePreview: (th: "system" | "light" | "dark") => void;
  onManagerQuit: () => void;
  onNavigate: (route: RouteId, subPath?: string) => void;
  onNavigateHash: (hash: string) => void;
  onReplaceHash: (hash: string) => void;
}

function renderSettingsPage(active: boolean, ctx: RenderPageContext) {
  return (
    <SettingsPage
      data={ctx.data}
      locale={ctx.locale}
      active={active}
      themePreview={ctx.themePreview}
      trayUpdateCheck={ctx.trayUpdateCheck}
      onRefresh={ctx.onRefreshSettings}
      onLocaleSaved={ctx.onLocaleSaved}
      onThemePreview={ctx.onThemePreview}
      onManagerQuit={ctx.onManagerQuit}
    />
  );
}

export function renderPage(route: RouteId, active: boolean, ctx: RenderPageContext) {
  switch (route) {
    case "overview":
      return (
        <OverviewPage
          data={ctx.data}
          live={ctx.live}
          sseConnected={ctx.sseConnected}
          locale={ctx.locale}
          onRefresh={async () => {
            await ctx.onRefreshStatus();
            await ctx.onRefreshModels();
          }}
          onNavigate={ctx.onNavigate}
          active={active}
        />
      );
    case "translate":
      return (
        <TranslatePage
          data={ctx.data}
          deviceInfo={ctx.deviceInfo}
          locale={ctx.locale}
          active={active}
          pendingScreenshot={ctx.pendingScreenshot}
          onClearPendingScreenshot={ctx.onClearPendingScreenshot}
          onRefresh={async () => {
            await ctx.onRefreshStatus();
          }}
          onNavigate={ctx.onNavigate}
        />
      );
    case "channels":
      return (
        <ChannelsPage
          data={ctx.data}
          subPath={ctx.routeState.route === "channels" ? ctx.routeState.subPath : ""}
          onConsumeSubPath={() => ctx.onReplaceHash("#channels")}
          locale={ctx.locale}
          onNavigate={ctx.onNavigate}
          active={active}
        />
      );
    case "local-models": {
      // WC 临时映射：WD 替换为 LocalModelsPage
      const sub = ctx.routeState.route === "local-models" ? ctx.routeState.subPath : "";
      if (sub === "instances" || sub.startsWith("instances/")) {
        const depSub = sub === "instances" ? "" : sub.slice("instances/".length);
        return (
          <DeploymentsPage
            data={ctx.data}
            subPath={depSub}
            installedModels={ctx.installedModels}
            locale={ctx.locale}
            onRefresh={async (trace) => {
              await ctx.onRefreshStatus(trace);
              await ctx.onRefreshModels(trace);
            }}
            onNavigateHash={ctx.onNavigateHash}
            active={active}
          />
        );
      }
      if (sub === "runtime" || sub.startsWith("runtime/")) {
        return (
          <DevicePage
            deviceInfo={ctx.deviceInfo}
            data={ctx.data}
            locale={ctx.locale}
            onDetect={ctx.onDetectDevice}
            active={active}
          />
        );
      }
      return (
        <ModelsPage
          data={ctx.data}
          installedModels={ctx.installedModels}
          deviceInfo={ctx.deviceInfo}
          locale={ctx.locale}
          onNavigate={ctx.onNavigate}
          onRefresh={async () => {
            await ctx.onRefreshStatus();
            await ctx.onRefreshModels();
          }}
          active={active}
        />
      );
    }
    case "glossary":
      // WC 临时映射：WD 替换为 GlossaryPage
      return renderSettingsPage(active, ctx);
    case "connection":
      return (
        <ConnectionPage
          data={ctx.data}
          locale={ctx.locale}
          onRefresh={async () => {
            await ctx.onRefreshStatus();
          }}
          active={active}
        />
      );
    case "cache":
      return (
        <CachePage
          data={ctx.data}
          locale={ctx.locale}
          onNavigate={ctx.onNavigate}
          onRefresh={async () => {
            await ctx.onRefreshStatus();
          }}
          active={active}
        />
      );
    case "tasks":
      // WC 临时映射：WD 替换为 TasksPage
      return (
        <ActivityPage
          operations={ctx.data.operations || []}
          onNavigate={ctx.onNavigate}
          locale={ctx.locale}
          onRefresh={async () => {
            await ctx.onRefreshStatus();
            await ctx.onRefreshModels();
          }}
          active={active}
        />
      );
    case "settings":
      return renderSettingsPage(active, ctx);
  }
}
