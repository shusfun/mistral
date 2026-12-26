import { useEffect, useState } from "preact/hooks";
import { IconClose, IconCopy, IconMinus, IconSquare } from "@shared/design-system/icons";
import { getWailsRuntime, isDesktopMode } from "../api";
import { t, type ManagerLocale } from "../i18n";
import { IconButton } from "../ui/primitives";
import { Brand } from "./Brand";

export function Titlebar({
  locale,
  platform,
  showBrand = false,
}: {
  locale: ManagerLocale;
  platform: string;
  showBrand?: boolean;
}) {
  const [maximised, setMaximised] = useState(false);

  useEffect(() => {
    if (!isDesktopMode) return;
    let disposed = false;
    const syncState = async () => {
      const rt = await getWailsRuntime();
      if (!rt?.Window || disposed) return;
      try {
        const isFull = await rt.Window.IsFullscreen();
        document.documentElement.classList.toggle(
          "fullscreen",
          Boolean(isFull),
        );
        setMaximised(Boolean(await rt.Window.IsMaximised()));
      } catch {
        // ignore window state query race
      }
    };
    void syncState();
    window.addEventListener("resize", syncState);
    return () => {
      disposed = true;
      window.removeEventListener("resize", syncState);
    };
  }, []);

  if (!isDesktopMode) return null;
  const isMac = platform.startsWith("darwin");

  return (
    <div
      class={
        showBrand ? "desktop-titlebar standalone" : "desktop-titlebar"
      }
      id="titlebar"
    >
      {showBrand ? (
        <span class="desktop-titlebar-brand">
          <Brand />
        </span>
      ) : null}
      {!isMac ? (
        <div class="desktop-window-controls">
          <IconButton
            id="window-minimize"
            label={t(locale, "minimizeWindow")}
            icon={<IconMinus size={12} />}
            onClick={async () => {
              const rt = await getWailsRuntime();
              await rt?.Window?.Minimise?.();
            }}
          />
          <IconButton
            id="window-maximize"
            label={t(locale, "maximizeWindow")}
            icon={maximised ? <IconCopy size={11} /> : <IconSquare size={11} />}
            onClick={async () => {
              const rt = await getWailsRuntime();
              await rt?.Window?.ToggleMaximise?.();
              setMaximised(Boolean(await rt?.Window?.IsMaximised?.()));
            }}
          />
          <IconButton
            id="window-close"
            label={t(locale, "closeWindow")}
            tone="danger"
            icon={<IconClose size={12} />}
            onClick={async () => {
              const rt = await getWailsRuntime();
              await rt?.Window?.Close?.();
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
