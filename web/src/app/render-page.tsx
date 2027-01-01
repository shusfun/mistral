import type { ManagerLocale } from "../i18n";
import { GlossaryPage } from "../pages/glossary/GlossaryPage";
import { LocalModelsPage } from "../pages/local-models/LocalModelsPage";
import { TranslatePage } from "../pages/TranslatePage";
import type { RouteId, StatusResponse } from "../types";

export interface RenderPageContext {
  data: StatusResponse;
  locale: ManagerLocale;
  onRefreshStatus: (trace?: string) => Promise<StatusResponse | null>;
  onNavigate: (route: RouteId, subPath?: string) => void;
}

export function renderPage(route: RouteId, active: boolean, ctx: RenderPageContext) {
  switch (route) {
    case "translate":
      return (
        <TranslatePage
          data={ctx.data}
          locale={ctx.locale}
          active={active}
          onRefresh={async () => {
            await ctx.onRefreshStatus();
          }}
          onNavigate={ctx.onNavigate}
        />
      );
    case "local-models":
      return <LocalModelsPage data={ctx.data} locale={ctx.locale} />;
    case "glossary":
      return (
        <GlossaryPage
          data={ctx.data}
          locale={ctx.locale}
          onRefresh={async () => {
            await ctx.onRefreshStatus();
          }}
        />
      );
  }
}
