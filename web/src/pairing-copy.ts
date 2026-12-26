// 配对审批文案与风险判定：首次连接与重新授权分开显示，并对未签名或与客户端类型不符的进程提示风险。
import type { ClientPairingTicket, ClientType } from "./llm-types";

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
    return en ? "Reauthorize this client?" : "重新授权这个客户端？";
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

export function pairingClientTypeLabel(type: ClientType | undefined, en: boolean): string {
  return type === "t3_powertools" ? "T3 PowerTools" : en ? "Browser extension" : "浏览器扩展";
}

/** 将可执行文件路径拆分为目录与文件名；目录允许换行，文件名整体不断开。 */
export function splitProgramPath(raw: string | undefined | null): { dir: string; file: string } {
  if (!raw) return { dir: "", file: "" };
  const trimmed = raw.trim().replace(/[\\/]+$/, (m, offset: number, str: string) => {
    if (offset === 0) return m[0];
    if (offset === 2 && /^[a-zA-Z]:/.test(str)) return m[0];
    return "";
  });
  if (!trimmed) return { dir: "", file: "" };
  const slash = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (slash < 0) return { dir: "", file: trimmed };
  if (slash === 0) return { dir: trimmed.slice(0, 1), file: trimmed.slice(1) };
  if (slash === 2 && /^[a-zA-Z]:/.test(trimmed)) {
    return { dir: trimmed.slice(0, 3), file: trimmed.slice(3) };
  }
  return { dir: trimmed.slice(0, slash), file: trimmed.slice(slash + 1) };
}

export function extractExeName(exePath: string | undefined | null): string {
  return splitProgramPath(exePath).file;
}

export function pairingExeDir(exePath: string | undefined | null): string {
  return splitProgramPath(exePath).dir;
}

/** 配对弹窗副行文案：仅保留「类型 · 版本」，不露出内部 client_id / extension_id。 */
export function pairingClientMeta(
  ticket: Pick<ClientPairingTicket, "client_type" | "version" | "client_id" | "extension_id">,
  en: boolean,
): string {
  const typeLabel = pairingClientTypeLabel(ticket.client_type, en);
  const rawVer = ticket.version?.trim() ?? "";
  const verLabel = rawVer ? `v${rawVer.replace(/^[vV]/, "")}` : "";
  return [typeLabel, verLabel].filter(Boolean).join(" · ");
}

export interface PairingFact {
  key: "program" | "signer" | "parent" | "location";
  label: string;
  value: string;
  dir?: string;
  file?: string;
  signerStatus?: { text: string; state: "ok" | "fault" | "attention" };
}

function normalizeDirForCompare(dir: string): string {
  return dir.trim().replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** 配对弹窗详情行：申请程序拆目录/文件名，位置与申请程序目录相同时去重。 */
export function pairingFacts(
  ticket: Pick<ClientPairingTicket, "requester">,
  en: boolean,
  opts?: { location?: string | null },
): PairingFact[] {
  const req = ticket.requester;
  const unknown = en ? "Unknown" : "未知";
  const program = splitProgramPath(req?.exe);
  const signerLabel = pairingSignerStatusLabel(req?.signer, req?.signer_valid, en);
  const facts: PairingFact[] = [
    {
      key: "program",
      label: en ? "Program" : "申请程序",
      value: req?.exe?.trim() || unknown,
      dir: program.dir,
      file: program.file,
    },
    {
      key: "signer",
      label: en ? "Signer" : "签名者",
      value: req?.signer?.trim() || unknown,
      signerStatus: signerLabel,
    },
    {
      key: "parent",
      label: en ? "Started by" : "启动者",
      value: req?.parent_exe?.trim() || unknown,
    },
  ];

  const locationValue = (opts?.location ?? "").trim() || program.dir;
  if (locationValue) {
    const sameAsProgramDir =
      Boolean(program.dir) && normalizeDirForCompare(locationValue) === normalizeDirForCompare(program.dir);
    if (!sameAsProgramDir) {
      facts.push({
        key: "location",
        label: en ? "Location" : "位置",
        value: locationValue,
      });
    }
  }
  return facts;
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
      ? "This client's previous credential was never used. Approving issues a new credential and immediately revokes the old one."
      : "这个客户端的旧凭证从未使用过。批准后换发新凭证，旧凭证立即失效。";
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
