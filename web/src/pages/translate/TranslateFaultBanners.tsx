import { FeedbackBanner, resolveError } from "@shared/design-system";
import type { ChannelView, RouteHealth } from "../../llm-types";
import type { RouteId } from "../../types";
import { FaultBanner } from "../../ui/fault-banner";
import { pickTranslateBanner } from "./translate-banners";

export function TranslateFaultBanners({
  uiLang,
  en,
  noSourceDisplayError,
  hasCloudChannel,
  routing,
  routeOrder,
  channels,
  routeHealth,
  nowMs,
  pendingCloudConfirm,
  allSegmentsFailed,
  isNoSourceAllFailed,
  firstFailedError,
  onNavigate,
  onConfirmCloud,
  onRetryAllFailed,
}: {
  uiLang: "zh-CN" | "en";
  en: boolean;
  noSourceDisplayError: string | null;
  hasCloudChannel: boolean;
  routing: string;
  routeOrder: readonly string[];
  channels: readonly ChannelView[];
  routeHealth: Record<string, RouteHealth | undefined>;
  nowMs?: number;
  pendingCloudConfirm: boolean;
  allSegmentsFailed: boolean;
  isNoSourceAllFailed: boolean;
  firstFailedError?: string;
  onNavigate: (route: RouteId, subPath?: string) => void;
  onConfirmCloud: () => void;
  onRetryAllFailed: () => void;
}) {
  const banner = pickTranslateBanner({
    en,
    noSourceDisplayError,
    noSourceResolvedMessage: noSourceDisplayError
      ? resolveError(noSourceDisplayError, uiLang).message
      : undefined,
    hasCloudChannel,
    routing,
    routeOrder,
    channels,
    routeHealth,
    nowMs,
  });

  return (
    <div class="mg-translate-banner-slot">
      {banner ? (
        <FaultBanner
          tone={banner.tone}
          reason={banner.reason}
          impact={banner.impact}
          action={{
            label: banner.action.label,
            onClick: () =>
              banner.action.target === "channels:new"
                ? onNavigate("channels", "new")
                : onNavigate("channels"),
          }}
        />
      ) : null}

      {pendingCloudConfirm ? (
        <FaultBanner
          tone="attention"
          reason={
            en
              ? "Allow recognized text to be sent to your configured cloud service? (Asked once per launch.)"
              : "允许将需要云端翻译的识别文字发给已配置的云端服务吗？（本次运行仅询问一次）"
          }
          action={{
            label: en ? "Allow cloud translation" : "允许云端翻译",
            onClick: onConfirmCloud,
          }}
        />
      ) : null}

      {allSegmentsFailed && !isNoSourceAllFailed ? (
        <FaultBanner
          tone="fault"
          reason={
            firstFailedError
              ? resolveError(firstFailedError, uiLang).message
              : en
                ? "All paragraphs failed to translate."
                : "全部段落翻译失败，请重试。"
          }
          action={{
            label: en ? "Retry" : "重试",
            onClick: onRetryAllFailed,
          }}
        />
      ) : null}

      <FeedbackBanner scope="translate" lang={uiLang} inline />
    </div>
  );
}
