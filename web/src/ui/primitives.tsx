// 管理台公共原语：页面头、分区、状态点、空状态、骨架屏、图标按钮、用量条、小标签、表格。
// 视觉变量统一来自 styles.css 的「管理台设计变量」一节。
import { Fragment, type ComponentChildren, type JSX } from "preact";
import { useId } from "preact/hooks";
import { Button } from "@shared/design-system";

export type Tone = "ok" | "warn" | "error" | "off" | "info" | "busy";

export function PageHeader({
  title,
  meta,
  description,
  actions,
}: {
  title: ComponentChildren;
  meta?: ComponentChildren;
  description?: ComponentChildren;
  actions?: ComponentChildren;
}) {
  return (
    <header class="ui-page-head">
      <div class="ui-page-head-main">
        <div class="ui-page-title-row">
          <h1 class="ui-page-title">{title}</h1>
          {meta ? <div class="ui-page-meta">{meta}</div> : null}
        </div>
        {description ? <p class="ui-page-desc">{description}</p> : null}
      </div>
      {actions ? <div class="ui-page-actions">{actions}</div> : null}
    </header>
  );
}

/** 页面里的一个分区：标题行 + 细边框面板。flush 时面板内无内边距（放列表或表格）。 */
export function Section({
  title,
  description,
  actions,
  flush = false,
  bare = false,
  children,
  id,
}: {
  title?: ComponentChildren;
  description?: ComponentChildren;
  actions?: ComponentChildren;
  flush?: boolean;
  /** 不画面板，内容直接落在画布上。 */
  bare?: boolean;
  children: ComponentChildren;
  id?: string;
}) {
  const titleId = useId();
  return (
    <section class="ui-section" id={id} aria-labelledby={title ? titleId : undefined}>
      {title || actions ? (
        <div class="ui-section-head">
          <div class="ui-section-head-text">
            {title ? (
              <h2 id={titleId} class="ui-section-title">
                {title}
              </h2>
            ) : null}
            {description ? <p class="ui-section-desc">{description}</p> : null}
          </div>
          {actions ? <div class="ui-section-actions">{actions}</div> : null}
        </div>
      ) : null}
      {bare ? children : <div class={flush ? "ui-panel flush" : "ui-panel"}>{children}</div>}
    </section>
  );
}

export function StatusDot({
  tone,
  children,
  title,
}: {
  tone: Tone;
  children?: ComponentChildren;
  title?: string;
}) {
  return (
    <span class="ui-status" data-tone={tone} title={title}>
      <span class="ui-dot" aria-hidden="true" />
      {children ? <span class="ui-status-text">{children}</span> : null}
    </span>
  );
}

export function EmptyState({
  icon,
  title,
  children,
  action,
  compact = false,
}: {
  icon?: ComponentChildren;
  title: ComponentChildren;
  children?: ComponentChildren;
  action?: ComponentChildren;
  compact?: boolean;
}) {
  return (
    <div class={compact ? "ui-empty compact" : "ui-empty"} role="status">
      {icon ? <div class="ui-empty-icon">{icon}</div> : null}
      <div class="ui-empty-title">{title}</div>
      {children ? <p class="ui-empty-text">{children}</p> : null}
      {action ? <div class="ui-empty-action">{action}</div> : null}
    </div>
  );
}

/** 骨架行：占住真实内容的高度，避免加载完成后布局跳动。 */
export function Skeleton({
  rows = 3,
  height = 44,
  label,
}: {
  rows?: number;
  height?: number;
  label: string;
}) {
  return (
    <div class="ui-skeleton" role="status" aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} class="ui-skeleton-row" style={{ height: `${height}px` }}>
          <span class="ui-skeleton-bar" style={{ width: `${18 + ((i * 7) % 10)}%` }} />
          <span class="ui-skeleton-bar" style={{ width: `${34 - ((i * 5) % 12)}%` }} />
          <span class="ui-skeleton-bar short" />
        </div>
      ))}
    </div>
  );
}

export function IconButton({
  label,
  icon,
  onClick,
  disabled,
  busy,
  tone,
  ...rest
}: {
  label: string;
  icon: ComponentChildren;
  onClick?: (e: MouseEvent) => void;
  disabled?: boolean;
  busy?: boolean;
  tone?: "danger";
} & Omit<JSX.IntrinsicElements["button"], "icon" | "label" | "onClick">) {
  return (
    <Button
      {...(rest as Record<string, unknown>)}
      size="sm"
      variant="ghost"
      class={tone === "danger" ? "ui-icon-btn danger" : "ui-icon-btn"}
      aria-label={label}
      title={label}
      disabled={disabled}
      busy={busy}
      icon={icon}
      onClick={onClick}
    />
  );
}

/** 用量条：value/max，超过 warnAt 变成警示色。 */
export function Meter({
  value,
  max,
  warnAt = 0.85,
  label,
}: {
  value: number;
  max: number;
  warnAt?: number;
  label: string;
}) {
  const ratio = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  return (
    <div
      class="ui-meter"
      data-tone={ratio >= warnAt ? "warn" : "ok"}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value}
    >
      <span class="ui-meter-fill" style={{ width: `${(ratio * 100).toFixed(2)}%` }} />
    </div>
  );
}

/** 等宽小标签：协议、类型、版本这类机器值。 */
export function Tag({
  children,
  tone,
  title,
}: {
  children: ComponentChildren;
  tone?: "accent" | "muted";
  title?: string;
}) {
  return (
    <span class="ui-tag" data-tone={tone} title={title}>
      {children}
    </span>
  );
}

export interface Column<T> {
  key: string;
  header: ComponentChildren;
  align?: "start" | "end" | "center";
  width?: string;
  render: (row: T) => ComponentChildren;
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  label,
  isExpanded,
  renderExpanded,
  onRowClick,
  rowClassName,
  maxHeight,
  fixedLayout = false,
  wrapClassName,
}: {
  columns: Column<T>[];
  rows: readonly T[];
  rowKey: (row: T, index: number) => string;
  label: string;
  isExpanded?: (row: T) => boolean;
  renderExpanded?: (row: T) => ComponentChildren;
  onRowClick?: (row: T) => void;
  rowClassName?: (row: T) => string | undefined;
  maxHeight?: string;
  fixedLayout?: boolean;
  wrapClassName?: string;
}) {
  const wrapClass = wrapClassName ? `ui-table-wrap ${wrapClassName}` : "ui-table-wrap";
  return (
    <div
      class={wrapClass}
      data-scrollable={maxHeight ? "true" : undefined}
      style={maxHeight ? { maxHeight } : undefined}
    >
      <table
        class="ui-table"
        data-fixed={fixedLayout ? "true" : undefined}
        aria-label={label}
      >
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} data-align={c.align} style={c.width ? { width: c.width } : undefined} scope="col">
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const key = rowKey(row, index);
            const expanded = Boolean(isExpanded?.(row) && renderExpanded);
            return (
              <Fragment key={key}>
                <tr
                  class={rowClassName?.(row)}
                  data-expanded={expanded ? "true" : undefined}
                  onClick={onRowClick ? () => onRowClick(row) : undefined}
                >
                  {columns.map((c) => (
                    <td key={c.key} data-align={c.align}>
                      {c.render(row)}
                    </td>
                  ))}
                </tr>
                {expanded ? (
                  <tr key={`${key}:detail`} class="ui-table-detail-row">
                    <td colSpan={columns.length}>{renderExpanded!(row)}</td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
