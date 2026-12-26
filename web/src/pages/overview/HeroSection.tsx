import { Button, IconTranslate } from "@shared/design-system";
import type { RouteId } from "../../types";
import { StatusText, statusLabel } from "../../ui/status-text";
import type { OverviewHeroModel } from "./hero-model";

export function HeroSection({
  hero,
  note,
  uiLang,
  onNavigate,
}: {
  hero: OverviewHeroModel;
  note?: string | null;
  uiLang: "zh-CN" | "en";
  onNavigate: (route: RouteId, subPath?: string) => void;
}) {
  const handleAction = () => {
    if (hero.action === "open-translate") {
      onNavigate("translate");
    } else if (hero.action === "view-channels") {
      onNavigate("channels");
    } else {
      onNavigate("channels", "new");
    }
  };

  return (
    <section class="ov-hero" data-tone={hero.tone} aria-label={hero.title}>
      <div class="ov-hero-main">
        <div class="ov-hero-title-row">
          <StatusText
            state={hero.tone}
            label={<span class="ui-sr-only">{statusLabel(hero.tone, uiLang)}</span>}
            lang={uiLang}
          />
          <h1 class="ov-hero-title">{hero.title}</h1>
        </div>
        {hero.detail ? <p class="ov-hero-detail">{hero.detail}</p> : null}
        {note ? <p class="ov-hero-note">{note}</p> : null}
      </div>
      <Button
        variant="primary"
        size="sm"
        class="ov-hero-action"
        icon={hero.action === "open-translate" ? <IconTranslate size={14} /> : undefined}
        onClick={handleAction}
      >
        {hero.actionLabel}
      </Button>
    </section>
  );
}
