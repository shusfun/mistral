// 配对审批文案与风险判定：首次连接与重新授权分开显示，并对未签名或与客户端类型不符的进程提示风险。
import type { ClientPairingTicket } from "./llm-types";

const KNOWN_BROWSER_EXES = new Set([
  "chrome.exe",
  "msedge.exe",
  "brave.exe",
  "firefox.exe",
  "vivaldi.exe",
  "opera.exe",
  "arc.exe",
  "chromium.exe",
  "ego.exe",
  "chrome",
  "google chrome",
  "chromium",
  "msedge",
  "microsoft edge",
  "brave",
  "brave browser",
  "firefox",
  "vivaldi",
  "opera",
  "arc",
  "ego",
]);

export function pairingDialogTitle(reauthorize: boolean | undefined, en: boolean): string {
  if (reauthorize) {
    return en ? "Reauthorize an existing client (approving replaces its old token)" : "重新授权已有客户端（批准后会替换旧 Token）";
  }
  return en ? "Allow this client to connect?" : "允许这个客户端连接吗？";
}

export function pairingApproveLabel(reauthorize: boolean | undefined, en: boolean): string {
  if (reauthorize) return en ? "Reauthorize" : "重新授权";
  return en ? "Allow" : "允许";
}

export function pairingPendingStatus(reauthorize: boolean | undefined, en: boolean): string {
  if (reauthorize) return en ? "Reauthorize" : "待重新授权";
  return en ? "Pending" : "待审批";
}

export function extractExeName(exePath: string | undefined | null): string {
  if (!exePath) return "";
  const normalized = exePath.replace(/\\/g, "/").trim();
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function pairingExeDir(exePath: string | undefined | null): string {
  if (!exePath) return "";
  const trimmed = exePath.trim();
  const slash = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (slash <= 0) return "";
  return trimmed.slice(0, slash);
}

export function pairingSignerStatusLabel(
  signer: string | undefined | null,
  signerValid: boolean | null | undefined,
  en: boolean,
): { text: string; state: "ok" | "fault" | "attention" } {
  const hasSigner = Boolean(signer && signer.trim());
  if (!hasSigner) {
    return { text: en ? "Unsigned" : "未签名", state: "attention" };
  }
  if (signerValid === true) {
    return { text: en ? "Valid signature" : "签名有效", state: "ok" };
  }
  if (signerValid === false) {
    return { text: en ? "Invalid signature" : "签名无效", state: "fault" };
  }
  return { text: en ? "Signature unverified" : "未签名", state: "attention" };
}

export function pairingRisk(
  ticket: Pick<ClientPairingTicket, "client_type" | "requester">,
  en = false,
): { warn: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const req = ticket.requester;
  const signer = req?.signer?.trim() ?? "";
  const signerValid = req?.signer_valid;
  const exe = req?.exe?.trim() ?? "";
  const exeName = extractExeName(exe).toLowerCase();
  const isBrowserExt = (ticket.client_type || "browser_extension") === "browser_extension";

  if (!signer) {
    reasons.push(en ? "Requester executable is unsigned or has no signature metadata." : "申请程序未签名或缺少签名信息。");
  } else if (signerValid !== true) {
    reasons.push(
      signerValid === false
        ? en
          ? "Requester signature is invalid."
          : "申请程序签名无效。"
        : en
          ? "Requester signature validity could not be verified."
          : "未能验证申请程序的签名有效性。",
    );
  }

  if (isBrowserExt && exeName && !KNOWN_BROWSER_EXES.has(exeName)) {
    reasons.push(
      en
        ? `Expected a browser process for a browser extension, but got ${extractExeName(exe)}.`
        : `申请类型为浏览器扩展，但发起进程是 ${extractExeName(exe)}，不是常见浏览器进程。`,
    );
  }

  return { warn: reasons.length > 0, reasons };
}

export function pairingReauthorizeNote(
  previousLastUsedAt: string | null | undefined,
  en: boolean,
  now = Date.now(),
): string {
  if (!previousLastUsedAt || !previousLastUsedAt.trim()) {
    return en
      ? "Never used before. Approving issues a new credential and immediately revokes the old one."
      : "从未使用，批准后换发新凭证，旧凭证立即失效。";
  }
  const parsed = Date.parse(previousLastUsedAt);
  if (!Number.isFinite(parsed) || !Number.isFinite(now)) {
    return en
      ? "Last used time is unknown. Approving issues a new credential and immediately revokes the old one."
      : "上次使用时间未知，批准后换发新凭证，旧凭证立即失效。";
  }
  const days = Math.max(0, Math.floor((now - parsed) / 86_400_000));
  return en
    ? `Last used ${days} days ago. Approving issues a new credential and immediately revokes the old one.`
    : `上次使用是 ${days} 天前，批准后换发新凭证，旧凭证立即失效。`;
}

export function pairingCodeHint(en: boolean): string {
  return en
    ? "Check the code if the client shows one; clients that connect automatically don't show a code, so verify that you recognize the requesting app."
    : "客户端显示了核对码就核对；自动连接的客户端不显示核对码，请看申请程序是不是你认识的。";
}
