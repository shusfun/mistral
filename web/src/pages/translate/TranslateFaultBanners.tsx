import { FeedbackBanner, resolveError } from "@shared/design-system";
import type { RouteId } from "../../types";
import { FaultBanner } from "../../ui/fault-banner";

export interface PrimaryRouteFault {
  tone: "fault" | "attention";
  label: string;
}

export function TranslateFaultBanners({
  uiLang,
  en,
  noSourceDisplayError,
  hasCloudChannel,
  routing,
  primaryFault,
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
  primaryFault: PrimaryRouteFault | null;
  pendingCloudConfirm: boolean;
  allSegmentsFailed: boolean;
  isNoSourceAllFailed: boolean;
  firstFailedError?: string;
  onNavigate: (route: RouteId, subPath?: string) => void;
  onConfirmCloud: () => void;
  onRetryAllFailed: () => void;
}) {
  return (
    <div class="mg-translate-banner-slot">
      {noSourceDisplayError ? (
        <FaultBanner
          tone="fault"
          reason={
            !hasCloudChannel && noSourceDisplayError === "install_engine_and_model_first"
              ? en
                ? "No translation source is available yet: local model is not installed and no cloud channel is configured."
                : "还没有可用的翻译来源：本地模型尚未安装，也没有配置云端渠道。"
              : resolveError(noSourceDisplayError, uiLang).message
          }
          action={{
            label: hasCloudChannel
              ? en
                ? "View channels"
                : "查看渠道"
              : en
                ? "Add channel"
                : "添加渠道",
            onClick: () =>
              hasCloudChannel
                ? onNavigate("channels")
                : onNavigate("channels", "new"),
          }}
        />
      ) : primaryFault ? (
        <FaultBanner
          tone={primaryFault.tone}
          reason={
            primaryFault.tone === "fault"
              ? en
                ? `Primary channel "${primaryFault.label}" is currently unavailable.`
                : `主渠道「${primaryFault.label}」当前不可用。`
              : en
                ? `Primary channel "${primaryFault.label}" is cooling down after errors.`
                : `主渠道「${primaryFault.label}」暂处于冷却中。`
          }
          action={{
            label: en ? "View channels" : "查看渠道",
            onClick: () => onNavigate("channels"),
          }}
        />
      ) : !hasCloudChannel && routing !== "local-only" ? (
        <FaultBanner
          tone="attention"
          reason={
            en
              ? "No cloud channel configured. Translations use the local model only."
              : "尚未配置云端渠道，当前仅使用本地模型翻译。"
          }
          action={{
            label: en ? "Add channel" : "添加渠道",
            onClick: () => onNavigate("channels", "new"),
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
