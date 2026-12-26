// 客户端与 API 页纯逻辑：版本号比较、状态判定、文案人话化、表格行构建与列定义。
import { h, type ComponentChildren } from "preact";
import { formatRelative, formatRelativeTitle } from "@shared/design-system/format";
import type {
  ClientEventKind,
  ClientPairingTicket,
  ClientView,
} from "../../llm-types";
import { pairingPendingStatus } from "../../pairing-copy";
import type { Column } from "../../ui/data-table";
import type { StatusState } from "../../ui/status-text";

export type ClientTableRow =
  | { kind: "pending"; key: string; ticket: ClientPairingTicket; index: number }
  | { kind: "client"; key: string; client: ClientView };

export interface ParsedVersion {
  core: [number, number, number];
  prerelease: string[];
}

export function parseVersion(raw: string | null | undefined): ParsedVersion | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^[vV]/, "").split("+")[0];
  if (!cleaned) return null;
  const dashIdx = cleaned.indexOf("-");
  const corePart = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const prePart = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : "";
  if (!corePart) return null;
  const nums = corePart.split(".");
  if (nums.length < 1 || nums.length > 3) return null;
  const parsed: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < nums.length; i++) {
    if (!/^\d+$/.test(nums[i])) return null;
    parsed[i] = Number(nums[i]);
  }
  const prerelease = prePart ? prePart.split(".").filter(Boolean) : [];
  return { core: parsed, prerelease };
}

export function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  const aHasPre = a.prerelease.length > 0;
  const bHasPre = b.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (aHasPre && !bHasPre) return -1;
  if (!aHasPre && bHasPre) return 1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    if (i >= a.prerelease.length) return -1;
    if (i >= b.prerelease.length) return 1;
    const pa = a.prerelease[i];
    const pb = b.prerelease[i];
    if (pa === pb) continue;
    const aNum = /^\d+$/.test(pa);
    const bNum = /^\d+$/.test(pb);
    if (aNum && bNum) return Number(pa) < Number(pb) ? -1 : 1;
    if (aNum) return -1;
    if (bNum) return 1;
    return pa < pb ? -1 : 1;
  }
  return 0;
}

/**
 * B6：按语义化版本号比较大小；仅当客户端版本严格低于随附版本时返回 true。
 * 任一缺失或无法解析时返回 false。
 */
export function isExtensionOutdated(
  version: string | null | undefined,
  bundleVersion: string | null | undefined,
): boolean {
  const v = parseVersion(version);
  const b = parseVersion(bundleVersion);
  if (!v || !b) return false;
  return compareVersions(v, b) < 0;
}

/** 插件模式下扩展目录由宿主托管，隐藏「打开目录」动作。 */
export function canOpenExtensionDir(opts?: { pluginMode?: boolean }): boolean { return !opts?.pluginMode; }

export function clientTypeText(type: string | undefined, en: boolean): string {
  return type === "t3_powertools"
    ? "T3 PowerTools"
    : en
      ? "Browser extension"
      : "浏览器扩展";
}

export function getClientDisplayName(
  client: Pick<ClientView, "display_name" | "label" | "client_type">,
  en: boolean,
): string {
  const display = client.display_name?.trim();
  if (display) return display;
  const label = client.label?.trim();
  if (label) return label;
  return clientTypeText(client.client_type, en);
}

export function exeBaseName(raw: string | null | undefined): string {
  if (!raw) return "";
  const normalized = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return "";
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function joinSubtitleParts(
  exe: string,
  signer: string | undefined,
  parent: string | undefined,
  en: boolean,
): string {
  const parts: string[] = [];
  if (exe) parts.push(exe);
  if (signer?.trim()) parts.push(signer.trim());
  if (parent) parts.push(en ? `started by ${parent}` : `由 ${parent} 启动`);
  return parts.length > 0 ? parts.join(" · ") : en ? "Unknown program" : "未知程序";
}

export function getClientSubtitle(
  client: Pick<ClientView, "approved_exe" | "approved_signer" | "approved_parent"> & {
    migrated?: boolean;
  },
  en: boolean,
): string {
  if (!client.approved_exe?.trim() && client.migrated) {
    return en ? "Legacy authorization · program not recorded" : "旧版授权 · 未记录程序";
  }
  return joinSubtitleParts(
    exeBaseName(client.approved_exe),
    client.approved_signer,
    exeBaseName(client.approved_parent),
    en,
  );
}

export function getClientSubtitleTitle(
  client: Pick<ClientView, "approved_exe" | "approved_signer" | "approved_parent"> & {
    migrated?: boolean;
  },
  en: boolean,
): string {
  if (!client.approved_exe?.trim() && client.migrated) {
    return en ? "Legacy authorization · program not recorded" : "旧版授权 · 未记录程序";
  }
  return joinSubtitleParts(
    client.approved_exe?.trim() ?? "",
    client.approved_signer,
    client.approved_parent?.trim() ?? "",
    en,
  );
}

function formatPendingSubtitle(
  ticket: Pick<ClientPairingTicket, "code" | "requester">,
  en: boolean,
  fullPath: boolean,
): string {
  const exe = fullPath ? ticket.requester?.exe?.trim() ?? "" : exeBaseName(ticket.requester?.exe);
  const reqText = joinSubtitleParts(exe, ticket.requester?.signer, undefined, en);
  const codeText = en ? `Code ${ticket.code}` : `核对码 ${ticket.code}`;
  return `${reqText} · ${codeText}`;
}

export function getPendingSubtitle(
  ticket: Pick<ClientPairingTicket, "code" | "requester">,
  en: boolean,
): string {
  return formatPendingSubtitle(ticket, en, false);
}

export function getPendingSubtitleTitle(
  ticket: Pick<ClientPairingTicket, "code" | "requester">,
  en: boolean,
): string {
  return formatPendingSubtitle(ticket, en, true);
}

export function getAuthorizedProgramNotice(
  client: Pick<ClientView, "migrated" | "approved_exe">,
  en: boolean,
): string | null {
  if (!client.approved_exe?.trim()) {
    return en
      ? "Legacy authorization — requesting program was not recorded. It will be recorded next time it reauthorizes."
      : "旧版授权，没有记录申请程序。下次重新授权时会记录。";
  }
  return null;
}

export function isMigratedUnused(
  client: Pick<ClientView, "migrated" | "last_used_at" | "status">,
): boolean {
  return client.status === "active" && Boolean(client.migrated) && !client.last_used_at;
}

export function humanizeEndReason(reason: string | null | undefined, en: boolean): string {
  switch (reason) {
    case "user": return en ? "Revoked by you" : "手动撤销";
    case "cli": return en ? "Revoked via CLI" : "通过命令行撤销";
    case "client_logout": return en ? "Signed out by client" : "客户端自行退出";
    case "idle": return en ? "Expired after being idle" : "长时间未使用已过期";
    case "replaced": return en ? "Replaced by reauthorization" : "已被重新授权替换";
    case "revoke_all": return en ? "Revoked in bulk" : "批量撤销";
    default: return reason?.trim() ? reason.trim() : en ? "Unknown reason" : "原因未知";
  }
}

export interface ClientStatusPresentation {
  state: StatusState;
  label: string;
  title?: string;
}

export function getClientStatusPresentation(
  client: Pick<ClientView, "online" | "migrated" | "last_used_at" | "status" | "end_reason">,
  en: boolean,
  now = Date.now(),
): ClientStatusPresentation {
  const lang = en ? "en" : "zh-CN";
  if (client.status !== "active") {
    return {
      state: "off",
      label: en ? "Ended" : "已失效",
      title: humanizeEndReason(client.end_reason, en),
    };
  }
  if (client.online) {
    return {
      state: "active",
      label: en ? "In use" : "正在使用",
    };
  }
  if (client.migrated && !client.last_used_at) {
    return {
      state: "attention",
      label: en ? "Unused since upgrade" : "升级后没用过",
    };
  }
  if (!client.last_used_at) {
    return { state: "ok", label: en ? "Authorized · not used yet" : "已授权 · 还没用过" };
  }
  const rel = formatRelative(client.last_used_at, lang, now);
  return {
    state: "ok",
    label: en ? `Last used ${rel}` : `最近使用 ${rel}`,
    title: client.last_used_at ? formatRelativeTitle(client.last_used_at, lang) : undefined,
  };
}

export function humanizeScope(scope: string, en: boolean): string {
  switch (scope) {
    case "status": return en ? "Check status" : "查看状态";
    case "translate": return en ? "Translate" : "翻译";
    case "events": return en ? "Receive live progress" : "接收实时进度";
    case "revise": return en ? "Submit revisions" : "提交人工修订";
    case "self": return en ? "Sign out itself" : "自行退出";
    default: return scope || (en ? "Unknown" : "未知");
  }
}

export function humanizeScopes(scopes: readonly string[] | undefined, en: boolean): string[] {
  if (!scopes || scopes.length === 0) return [];
  return scopes.map((s) => humanizeScope(s, en));
}

export function humanizeClientEventKind(kind: ClientEventKind | string, en: boolean): string {
  switch (kind) {
    case "authorized": return en ? "Authorized" : "授权";
    case "reauthorized": return en ? "Reauthorized" : "重新授权";
    case "revoked": return en ? "Revoked" : "撤销";
    case "expired": return en ? "Expired" : "过期失效";
    case "rejected": return en ? "Declined" : "拒绝";
    case "replaced": return en ? "Replaced" : "被替换";
    default: return kind || (en ? "Unknown" : "未知");
  }
}

const EVENT_DETAIL_END_REASONS = new Set([
  "user",
  "cli",
  "client_logout",
  "idle",
  "replaced",
  "revoke_all",
]);

export function humanizeEventDetail(
  detail: string | null | undefined,
  en = false,
): string {
  const key = detail?.trim();
  if (!key) return "";
  if (key === "migrated") return en ? "Migrated from legacy version" : "从旧版迁移";
  return EVENT_DETAIL_END_REASONS.has(key) ? humanizeEndReason(key, en) : "";
}

export function formatIdleExpiry(
  client: Pick<ClientView, "status" | "expires_policy" | "expires_at">,
  en: boolean,
  now = Date.now(),
): string {
  if (client.status !== "active") {
    return "—";
  }
  if (client.expires_policy === "never") {
    return en ? "Never expires" : "永不过期";
  }
  if (!client.expires_at) {
    return en ? "Unknown" : "未知";
  }
  const ms = Date.parse(client.expires_at);
  if (!Number.isFinite(ms) || !Number.isFinite(now)) {
    return en ? "Unknown" : "未知";
  }
  const diff = ms - now;
  if (diff <= 0) {
    return en ? "Expired" : "已过期";
  }
  const days = Math.ceil(diff / 86_400_000);
  if (days <= 1) {
    return en ? "Within 1 day" : "1 天内失效";
  }
  return en ? `In ${days} d` : `${days} 天后失效`;
}

export function policyLabel(days: number, en: boolean): string {
  if (days === 0) return en ? "Never" : "永不";
  return en ? `${days} days` : `${days} 天`;
}

export function localTokenHint(tokenValue?: string | null, en = false): string {
  const value = tokenValue?.trim() ?? "";
  if (value.length >= 4) {
    const tail = value.slice(-4);
    return value.startsWith("mst_") ? `mst_…${tail}` : `…${tail}`;
  }
  return en ? "Set · click Reveal to view" : "已设置 · 点「显示」查看";
}

export function tokenMaskHint(tokenValue: string, lastHint: string, en = false): string {
  const value = tokenValue.trim();
  if (value.length >= 4) return localTokenHint(value, en);
  if (lastHint.trim()) return lastHint.trim();
  return localTokenHint(undefined, en);
}

export function buildClientTableRows(
  pending: readonly ClientPairingTicket[],
  clients: readonly ClientView[],
): ClientTableRow[] {
  const rows: ClientTableRow[] = [];
  const activePending = pending.filter((p) => p.status === "pending");
  activePending.forEach((ticket, index) => {
    rows.push({ kind: "pending", key: `pending:${ticket.request_id}`, ticket, index });
  });
  for (const client of clients) {
    rows.push({ kind: "client", key: `client:${client.id}`, client });
  }
  return rows;
}

export interface BuildClientColumnsOptions {
  en: boolean;
  bundleVersion: string | undefined;
  now?: number;
  onReview: (requestId: string) => void;
  onOpenDetail: (client: ClientView) => void;
  onRevoke: (client: ClientView) => void;
  /** 由视图层注入真实 Button / StatusText 原语；单测可省略以测列定义结构。 */
  renderStatus?: (props: { state: StatusState; label: string; title?: string; dot?: boolean }) => ComponentChildren;
  renderActionButton?: (props: {
    label: string;
    variant: "primary" | "secondary" | "danger";
    onClick: () => void;
  }) => ComponentChildren;
}

function renderPendingSubtitle(ticket: ClientPairingTicket, en: boolean): ComponentChildren {
  return h(
    "span",
    { class: "conn-row-sub ui-muted", title: getPendingSubtitleTitle(ticket, en) },
    getPendingSubtitle(ticket, en),
  );
}

export function buildClientColumns(opts: BuildClientColumnsOptions): Column<ClientTableRow>[] {
  const { en, bundleVersion, now = Date.now(), onReview, onOpenDetail, onRevoke } = opts;
  const lang = en ? "en" : "zh-CN";
  const renderStatus =
    opts.renderStatus ??
    ((p) => h("span", { class: "ui-status", "data-state": p.state, title: p.title }, p.label));
  const renderActionButton =
    opts.renderActionButton ?? ((p) => h("span", { class: "conn-action-stub" }, p.label));

  return [
    {
      key: "name",
      header: en ? "Client" : "客户端",
      priority: "primary",
      render: (row) => {
        if (row.kind === "pending") {
          const title = row.ticket.client_label?.trim() || clientTypeText(row.ticket.client_type, en);
          return h(
            "div",
            { class: "conn-row-name" },
            h("strong", { class: "conn-row-title", title }, title),
            renderPendingSubtitle(row.ticket, en),
          );
        }
        const title = getClientDisplayName(row.client, en);
        const sub = getClientSubtitle(row.client, en);
        const fullTitle = getClientSubtitleTitle(row.client, en);
        return h(
          "div",
          { class: "conn-row-name" },
          h("strong", { class: "conn-row-title", title }, title),
          h("span", { class: "conn-row-sub ui-muted", title: fullTitle }, sub),
        );
      },
    },
    {
      key: "version",
      header: en ? "Version" : "版本",
      width: "104px",
      priority: "secondary",
      render: (row) => {
        if (row.kind === "pending") {
          return row.ticket.version ? `v${row.ticket.version.replace(/^[vV]/, "")}` : en ? "Unknown" : "未知";
        }
        const ver = row.client.client_version?.trim();
        const verText = ver ? `v${ver.replace(/^[vV]/, "")}` : en ? "Unknown" : "未知";
        const outdated =
          row.client.status === "active" &&
          row.client.client_type === "browser_extension" &&
          isExtensionOutdated(ver, bundleVersion);
        if (!outdated) {
          return h("span", { class: "ui-num" }, verText);
        }
        const title = bundleVersion
          ? en
            ? `Older than bundled (v${bundleVersion}); reload in Extensions`
            : `比随附版本旧（随附 v${bundleVersion}），去扩展页刷新`
          : en
            ? "Reload in Extensions"
            : "去扩展页刷新";
        return h(
          "div",
          { class: "conn-version-cell" },
          h("span", { class: "ui-num" }, verText),
          renderStatus({ state: "attention", dot: false, label: en ? "Older than bundled" : "比随附版本旧", title }),
        );
      },
    },
    {
      key: "status",
      header: en ? "Status" : "状态",
      width: en ? "192px" : "168px",
      priority: "primary",
      render: (row) => {
        if (row.kind === "pending") {
          return renderStatus({
            state: "queued",
            label: row.ticket.reauthorize
              ? pairingPendingStatus(true, en)
              : en
                ? "Waiting approval"
                : "等待审批",
          });
        }
        const pres = getClientStatusPresentation(row.client, en, now);
        return renderStatus({ state: pres.state, label: pres.label, title: pres.title });
      },
    },
    {
      key: "first_authorized",
      header: en ? "First authorized" : "首次授权",
      width: "96px",
      priority: "secondary",
      render: (row) => {
        if (row.kind === "pending") {
          return h(
            "span",
            { class: "ui-num ui-muted", title: formatRelativeTitle(row.ticket.created_at, lang) },
            formatRelative(row.ticket.created_at, lang, now),
          );
        }
        const first = row.client.first_authorized_at;
        return h(
          "span",
          { class: "ui-num ui-muted", title: first ? formatRelativeTitle(first, lang) : undefined },
          first ? formatRelative(first, lang, now) : en ? "Unknown" : "未知",
        );
      },
    },
    {
      key: "idle_expiry",
      header: en ? "Idle expiry" : "闲置失效",
      width: "96px",
      priority: "secondary",
      render: (row) => {
        if (row.kind === "pending") return "—";
        const text = formatIdleExpiry(row.client, en, now);
        const title =
          row.client.status === "active" && row.client.expires_at && row.client.expires_policy !== "never"
            ? formatRelativeTitle(row.client.expires_at, lang)
            : undefined;
        return h("span", { class: "ui-num ui-muted", title }, text);
      },
    },
    {
      key: "actions",
      header: en ? "Actions" : "操作",
      align: "end",
      width: en ? "156px" : "120px",
      priority: "primary",
      render: (row) => {
        if (row.kind === "pending") {
          return renderActionButton({
            label: en ? "Review" : "审批",
            variant: row.index === 0 ? "primary" : "secondary",
            onClick: () => onReview(row.ticket.request_id),
          });
        }
        const showDirectRevoke = isMigratedUnused(row.client);
        return h(
          "div",
          { class: "conn-row-actions" },
          renderActionButton({
            label: en ? "Details" : "详情",
            variant: "secondary",
            onClick: () => onOpenDetail(row.client),
          }),
          showDirectRevoke
            ? renderActionButton({
                label: en ? "Revoke" : "撤销",
                variant: "danger",
                onClick: () => onRevoke(row.client),
              })
            : null,
        );
      },
    },
  ];
}
