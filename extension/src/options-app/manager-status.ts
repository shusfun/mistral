import { resolvePageError } from "../inpage/errors-lite";
import type { StatusTone } from "../ui/status";
import type { ManagerConnectionStatus } from "./types";

export type PairOutcome = "rejected" | "expired" | "failed" | null;

export type Phase =
  | "checking"
  | "offline"
  | "updating"
  | "incompatible"
  | "unpaired"
  | "pairing"
  | "rejected"
  | "expired"
  | "failed"
  | "connection-error"
  | "paired";

export const MANAGER_GROUP_TITLE = {
  zh: "mistral 本地服务",
  en: "mistral Local Service",
} as const;

export function phaseOf(
  status: ManagerConnectionStatus | null,
  pairing: unknown,
  pairOutcome: PairOutcome,
): Phase {
  if (!status) return "checking";
  if (!status.reachable) return "offline";
  if (status.updating) return "updating";
  if (status.compatible === false) return "incompatible";
  if (status.paired && status.connectionError) return "connection-error";
  if (status.paired) return "paired";
  if (pairing) return "pairing";
  if (pairOutcome === "rejected") return "rejected";
  if (pairOutcome === "expired") return "expired";
  if (pairOutcome === "failed") return "failed";
  return "unpaired";
}

export function statusToneLabel(phase: Phase, en: boolean): [StatusTone, string] {
  switch (phase) {
    case "checking":
      return ["idle", en ? "Checking…" : "正在检测…"];
    case "offline":
      return ["error", en ? "Not running" : "未运行"];
    case "updating":
      return ["warning", en ? "Updating" : "正在更新"];
    case "incompatible":
      return ["warning", en ? "Version mismatch" : "版本不兼容"];
    case "unpaired":
      return ["warning", en ? "Not paired" : "待配对"];
    case "pairing":
      return ["pending", en ? "Waiting for approval" : "等待确认"];
    case "rejected":
      return ["error", en ? "Rejected" : "已拒绝"];
    case "expired":
      return ["warning", en ? "Expired" : "已过期"];
    case "failed":
      return ["error", en ? "Pairing failed" : "配对失败"];
    case "connection-error":
      return ["error", en ? "Connection error" : "连接异常"];
    case "paired":
      return ["ok", en ? "Paired" : "已配对"];
  }
}

export interface ManagerStatusLineResult {
  phase: Phase;
  tone: StatusTone;
  label: string;
  detail: string;
}

export function managerStatusLine(
  status: ManagerConnectionStatus | null,
  en: boolean,
): ManagerStatusLineResult {
  const phase = phaseOf(status, null, null);
  const [tone, label] = statusToneLabel(phase, en);
  const lang = en ? "en" : "zh-CN";

  if (phase === "offline") {
    return {
      phase,
      tone,
      label,
      detail: en
        ? "mistral is unavailable. Make sure mistral (or Berth, if it hosts mistral) is running."
        : "未检测到 mistral 服务，请确认 mistral（或托管它的 Berth）正在运行。",
    };
  }
  if (phase === "updating") {
    return {
      phase,
      tone,
      label,
      detail: en
        ? "mistral is applying an update and restarting."
        : "服务正在安装更新并重启。",
    };
  }
  if (phase === "unpaired") {
    return {
      phase,
      tone,
      label,
      detail: en
        ? "Pair once and Qingyi sends page text to mistral, sharing its cache, dictionaries and route order."
        : "配对一次后，轻译会把网页文字交给 mistral 翻译，并共用它的缓存、词库和路由顺序。",
    };
  }
  if (phase === "connection-error") {
    return {
      phase,
      tone,
      label,
      detail: resolvePageError(
        status?.connectionError || "NETWORK_OR_RESPONSE_ERROR",
        lang,
      ).message,
    };
  }
  if (phase === "incompatible") {
    return {
      phase,
      tone,
      label,
      detail:
        status?.incompatibleReason === "extension_too_old"
          ? en
            ? "Reinstall the extension from mistral's Connection page so both sides speak the same API."
            : "请在 mistral 的「连接」页重新安装扩展，让两边使用同一版接口。"
          : en
            ? `It reports client API v${status?.apiVersion ?? 0}; Qingyi needs v1 or later. Update mistral, then refresh.`
            : `它提供的接口版本是 v${status?.apiVersion ?? 0}，轻译需要 v1 及以上。请先更新 mistral，再刷新状态。`,
    };
  }
  return { phase, tone, label, detail: "" };
}

export function pairingCopy(en: boolean) {
  return {
    title: en ? "Approve in Berth's mistral plugin" : "去 Berth 中的 mistral 插件页点「批准配对」",
    description: en
      ? "Check that Berth's mistral plugin shows the same six digits and approve. If berth:// links are not enabled on Windows, open Berth directly."
      : "在 Berth 的 mistral 插件页核对这 6 位数字并点击批准，通过后这里会自动更新；若 Windows 尚未启用 berth:// 协议，请手动打开 Berth。",
    openLabel: en ? "Open in Berth" : "在 Berth 中打开",
    rejectedDetail: en
      ? "The request was declined in Berth's mistral plugin. Click 'Pair again' whenever you're ready."
      : "Berth 的 mistral 插件页拒绝了本次连接请求，如需使用请点击「重新配对」。",
  };
}

export function routeStateText(state: string, en: boolean): [StatusTone, string] {
  switch (state) {
    case "ok":
      return ["ok", en ? "Ready" : "可用"];
    case "cooldown":
      return ["warning", en ? "Cooling down" : "冷却中"];
    case "half_open":
      return ["warning", en ? "Waiting to retry" : "等待重试"];
    case "failed":
      return ["error", en ? "Needs attention" : "需处理"];
    case "disabled":
      return ["idle", en ? "Disabled" : "已停用"];
    default:
      return ["idle", en ? "Unknown" : "未知"];
  }
}

export function formatManagerVersion(version: string): string {
  return version.trim().replace(/^v+/i, "");
}

export function kindText(kind: string, en: boolean) {
  if (kind === "local") return en ? "Local" : "本地";
  if (kind === "deepl") return "DeepL";
  return en ? "LLM" : "大模型";
}
