import { StateBlock } from "@shared/design-system";
import { Titlebar } from "../components/Titlebar";
import { toUiLang, type ManagerLocale } from "../i18n";

export function ManagerStoppedView({
  locale,
  platform,
  onReconnect,
}: {
  locale: ManagerLocale;
  platform: string;
  onReconnect: () => void;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  return (
    <>
      <Titlebar locale={locale} platform={platform} showBrand />
      <div style={{ maxWidth: "560px", margin: "96px auto", padding: "20px" }}>
        <StateBlock
          kind="empty"
          title={en ? "mistral Has Stopped" : "mistral 后台服务已安全退出"}
          message={
            en
              ? "All local inference engines have been unloaded and background polling is closed. Relaunch mistral anytime to reconnect."
              : "所有本地推理引擎均已停止卸载。再次启动 mistral 后点击下方重新连接即可。"
          }
          retryLabel={en ? "Reconnect" : "重新连接"}
          onRetry={onReconnect}
          lang={uiLang}
        />
      </div>
    </>
  );
}
