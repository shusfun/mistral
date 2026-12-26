// 客户端列表表格行构建与列定义：从 model.ts 拆分出来，保持单文件职责清晰且 ≤ 400 行。
import { h, type ComponentChildren } from "preact";
import { formatRelative, formatRelativeTitle } from "@shared/design-system/format";
import type { ClientPairingTicket, ClientView } from "../../llm-types";
import { pairingPendingStatus } from "../../pairing-copy";
import type { Column } from "../../ui/data-table";
import type { StatusState } from "../../ui/status-text";
import {
  clientTypeText,
  formatIdleExpiry,
  getClientDisplayName,
  getClientStatusPresentation,
  getClientSubtitle,
  getClientSubtitleTitle,
  getPendingSubtitle,
  getPendingSubtitleTitle,
  isExtensionOutdated,
  isMigratedUnused,
} from "./model";

export type ClientTableRow =
  | { kind: "pending"; key: string; ticket: ClientPairingTicket; index: number }
  | { kind: "client"; key: string; client: ClientView };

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
