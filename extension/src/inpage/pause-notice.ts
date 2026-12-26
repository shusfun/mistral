import {
  resolvePageError as resolveError,
  shortErrorTitle,
} from "./errors-lite";
import type { SendFn, UpdateProgressFn } from "./content-helpers";

export function showPauseErrorNotice(params: {
  errorCode: string;
  lang: string;
  isEn: boolean;
  send: SendFn;
  openManagerWithFeedback: (route?: string) => void;
  updateProgress: UpdateProgressFn;
}) {
  const {
    errorCode,
    lang,
    isEn,
    send,
    openManagerWithFeedback,
    updateProgress,
  } = params;

  if (errorCode === "MANAGER_OFFLINE") {
    updateProgress(
      isEn ? "mistral service not responding" : "mistral 服务未响应",
      isEn
        ? "Make sure mistral or Berth is running"
        : "请确认 mistral 或 Berth 正在运行",
      "warning",
      true,
      isEn ? "Open Connection Guide" : "打开连接说明",
      () => {
        void send("OPEN_SETTINGS", { section: "manager" }).catch(() => {});
      },
    );
    return;
  }
  if (errorCode === "MANAGER_UPDATING") {
    updateProgress(
      isEn ? "mistral Manager Updating" : "管理器正在更新重启",
      isEn
        ? "Wait a few seconds, then translate again"
        : "稍候数秒重启完成后再次点击翻译即可",
      "warning",
      true,
    );
    return;
  }
  if (errorCode === "MANAGER_UNPAIRED") {
    updateProgress(
      isEn ? "Manager Not Paired Yet" : "尚未与 mistral 配对",
      isEn
        ? "Pair once in Qingyi Settings and approve in mistral"
        : "首次使用需配对一次，无需复制粘贴 Token",
      "warning",
      true,
      isEn ? "Pair Now" : "立即配对",
      () => {
        void send("OPEN_SETTINGS", { section: "manager" }).catch(() => {});
      },
    );
    return;
  }
  const resolved = resolveError(errorCode, lang);
  const action = resolved.action;
  updateProgress(
    shortErrorTitle(errorCode, lang),
    resolved.message,
    resolved.isCancelled ? "neutral" : "error",
    !resolved.isCancelled,
    !resolved.isCancelled
      ? action?.label || (isEn ? "Open mistral" : "打开管理器排查")
      : undefined,
    !resolved.isCancelled
      ? () => {
          if (action?.kind === "reload-page") {
            window.location.reload();
            return;
          }
          if (action?.kind === "open-settings") {
            void send("OPEN_SETTINGS", {
              section: action.route || "manager",
            }).catch(() => {});
          } else {
            openManagerWithFeedback(action?.route || "");
          }
        }
      : undefined,
  );
}
