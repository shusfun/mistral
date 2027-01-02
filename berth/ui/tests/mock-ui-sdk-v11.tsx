import { useState, type ReactNode } from "react";

export type ExtToastTone = "ok" | "info" | "warn";
export type ExtBannerKind = "network" | "parse" | "business" | "blocked" | "info" | "success";
export type ExtBannerTone = "danger" | "warn" | "info" | "ok";

export interface ExtBannerError {
  readonly kind: ExtBannerKind;
  readonly message: string;
  readonly detail?: string;
}

export interface ExtMenuAnchorPoint {
  readonly left: number;
  readonly right?: number;
  readonly top: number;
  readonly bottom: number;
  readonly align?: "start" | "end";
}

export interface ExtMenuAnchorEventLike {
  readonly type?: string;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly currentTarget: {
    readonly getBoundingClientRect: () => {
      readonly left: number;
      readonly right: number;
      readonly top: number;
      readonly bottom: number;
    };
  };
}

export function extMenuAnchor(event: ExtMenuAnchorEventLike, align: "start" | "end" = "start"): ExtMenuAnchorPoint {
  const { clientX: x, clientY: y } = event;
  if (
    event.type === "contextmenu" &&
    typeof x === "number" &&
    typeof y === "number" &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    (x > 0 || y > 0)
  ) {
    return { left: x, top: y, bottom: y };
  }
  const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
  const nextBottom = bottom + 3;
  return align === "end" ? { left, right, top, bottom: nextBottom, align } : { left, top, bottom: nextBottom };
}

export interface ExtAnchoredMenuItem {
  readonly label: string;
  readonly icon?: string;
  readonly shortcut?: string;
  readonly count?: number | string;
  readonly ariaLabel?: string;
  readonly checked?: boolean;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly dividerBefore?: boolean;
  readonly sectionLabel?: string;
  readonly action: () => void;
}

export interface ExtAnchoredMenuProps {
  readonly anchor: ExtMenuAnchorPoint;
  readonly onClose: () => void;
  readonly label: string;
  readonly heading?: ReactNode;
  readonly headingLeading?: ReactNode;
  readonly subheading?: ReactNode;
  readonly size?: "default" | "compact";
  readonly items: readonly ExtAnchoredMenuItem[];
}

export function ExtAnchoredMenu(props: ExtAnchoredMenuProps): ReactNode {
  const { anchor, onClose, label, heading, headingLeading, subheading, size, items } = props;
  return (
    <div role="menu" aria-label={label} data-size={size ?? "default"} style={{ left: anchor.left, top: anchor.bottom }}>
      {heading || headingLeading || subheading ? (
        <div data-testid="menu-heading">
          {headingLeading}
          {heading}
          {subheading}
        </div>
      ) : null}
      {items.map((item, idx) => (
        <div key={`${item.label}-${idx}`}>
          {item.dividerBefore ? <hr /> : null}
          {item.sectionLabel ? <div>{item.sectionLabel}</div> : null}
          <button
            type="button"
            role="menuitem"
            aria-label={item.ariaLabel}
            aria-checked={item.checked}
            disabled={item.disabled}
            title={item.disabled ? item.disabledReason : undefined}
            data-danger={item.danger ? "true" : undefined}
            onClick={() => {
              if (item.disabled) return;
              item.action();
              onClose();
            }}
          >
            <span>{item.label}</span>
            {item.count !== undefined ? <span>{item.count}</span> : null}
            {item.shortcut ? <kbd>{item.shortcut}</kbd> : null}
          </button>
        </div>
      ))}
    </div>
  );
}

export type ExtOverlayDialogWidth = "sm" | "md" | "lg" | "xl";

export interface ExtOverlayDialogProps {
  readonly open: boolean;
  readonly label: string;
  readonly describedBy?: string;
  readonly dialogClassName?: string;
  readonly onCancel: () => void;
  readonly title?: ReactNode;
  readonly footer?: ReactNode;
  readonly footerStart?: ReactNode;
  readonly width?: ExtOverlayDialogWidth;
  readonly dismissOnScrim?: boolean;
  readonly busy?: boolean;
  readonly children: ReactNode;
}

export function ExtOverlayDialog(props: ExtOverlayDialogProps): ReactNode {
  const { open, label, describedBy, dialogClassName, onCancel, title, footer, footerStart, width, busy, children } = props;
  if (!open) return null;
  return (
    <div role="dialog" aria-label={label} aria-describedby={describedBy} data-width={width ?? "md"} className={dialogClassName}>
      <header>
        {title ? <h4>{title}</h4> : null}
        <button type="button" aria-label="Close" disabled={busy} onClick={onCancel}>
          Close
        </button>
      </header>
      <div>{children}</div>
      {footerStart || footer ? (
        <footer>
          <div>{footerStart}</div>
          <div>{footer}</div>
        </footer>
      ) : null}
    </div>
  );
}

export interface ExtFormDialogProps {
  readonly title: string;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onSubmit: () => void;
  readonly submitLabel: string;
  readonly submitVariant?: "primary" | "secondary";
  readonly submitting?: boolean;
  readonly canSubmit?: boolean;
  readonly disabledReason?: string;
  readonly error?: ExtBannerError | null;
  readonly dismissOnScrim?: boolean;
  readonly footerStart?: ReactNode;
  readonly width?: ExtOverlayDialogWidth;
  readonly children: ReactNode;
}

export function ExtFormDialog(props: ExtFormDialogProps): ReactNode {
  const { title, open, onClose, onSubmit, submitLabel, submitVariant, submitting, canSubmit = true, disabledReason, error, footerStart, width, children } = props;
  if (!open) return null;
  const submitDisabled = Boolean(submitting || !canSubmit);
  return (
    <div role="dialog" aria-label={title} data-width={width ?? "md"}>
      <h4>{title}</h4>
      {error ? (
        <div role="alert" data-kind={error.kind}>
          {error.message}
        </div>
      ) : null}
      <div>{children}</div>
      <footer>
        <div>{footerStart}</div>
        <button type="button" disabled={submitting} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          data-variant={submitVariant ?? "primary"}
          disabled={submitDisabled}
          title={submitDisabled ? disabledReason : undefined}
          onClick={onSubmit}
        >
          {submitLabel}
        </button>
      </footer>
    </div>
  );
}

export interface ExtBannerStackAction {
  readonly label: string;
  readonly onClick: () => void;
  readonly variant?: "primary" | "secondary" | "ghost" | "danger" | "link";
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly busy?: boolean;
}

export interface ExtBannerStackItem {
  readonly id: string;
  readonly tone: ExtBannerTone;
  readonly message: ReactNode;
  readonly detail?: ReactNode;
  readonly action?: ExtBannerStackAction;
  readonly secondaryAction?: ExtBannerStackAction;
  readonly onDismiss?: () => void;
  readonly priority?: number;
}

export interface ExtBannerStackProps {
  readonly items: readonly ExtBannerStackItem[];
  readonly maxVisible?: number;
  readonly className?: string;
}

export function ExtBannerStack({ items, maxVisible = 1, className }: ExtBannerStackProps): ReactNode {
  if (items.length === 0 || maxVisible <= 0) return null;
  const visible = [...items]
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => (b.item.priority ?? 0) - (a.item.priority ?? 0) || a.idx - b.idx)
    .slice(0, maxVisible)
    .map((entry) => entry.item);

  return (
    <div data-testid="ext-banner-stack" className={className}>
      {visible.map((item) => (
        <div key={item.id} role="alert" data-banner-id={item.id} data-tone={item.tone}>
          <span>{item.message}</span>
          {item.detail ? <span>{item.detail}</span> : null}
          {item.action ? (
            <button type="button" disabled={item.action.disabled || item.action.busy} title={item.action.disabledReason} onClick={item.action.onClick}>
              {item.action.label}
            </button>
          ) : null}
          {item.secondaryAction ? (
            <button type="button" disabled={item.secondaryAction.disabled || item.secondaryAction.busy} title={item.secondaryAction.disabledReason} onClick={item.secondaryAction.onClick}>
              {item.secondaryAction.label}
            </button>
          ) : null}
          {item.onDismiss ? (
            <button type="button" aria-label="Dismiss" onClick={item.onDismiss}>
              Dismiss
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export type ExtSkeletonVariant =
  | "rows"
  | "cards"
  | "volumes"
  | "workbench"
  | "terminal"
  | "table"
  | "git-workbench"
  | "git-diff"
  | "git-graph"
  | "db-workbench"
  | "db-grid"
  | "form-card";

export interface ExtSkeletonPanelProps {
  readonly rows?: number;
  readonly variant?: ExtSkeletonVariant;
  readonly detached?: boolean;
  readonly compact?: boolean;
  readonly error?: ExtBannerError | null;
  readonly onRetry?: () => void;
}

export function ExtSkeletonPanel({ rows = 3, variant = "rows", detached, compact, error, onRetry }: ExtSkeletonPanelProps): ReactNode {
  return (
    <div
      data-testid="ext-skeleton"
      data-variant={variant}
      data-rows={rows}
      data-detached={detached ? "true" : undefined}
      data-compact={compact ? "true" : undefined}
    >
      {error ? <div>{error.message}</div> : null}
      {error && onRetry ? (
        <button type="button" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  );
}

export function ExtRelativeTime({ iso }: { readonly iso?: string }): ReactNode {
  return <time dateTime={iso}>{iso ?? "—"}</time>;
}

export interface ExtInlineConfirmRowConfirmation {
  readonly label: string;
  readonly value: string;
  readonly expected: string;
  readonly onChange: (value: string) => void;
}

export interface ExtInlineConfirmRowProps {
  readonly open: boolean;
  readonly message: ReactNode;
  readonly label?: string;
  readonly secondary?: ReactNode;
  readonly confirmLabel: string;
  readonly danger?: boolean;
  readonly confirmVariant?: "primary" | "secondary";
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly confirmation?: ExtInlineConfirmRowConfirmation;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

export function ExtInlineConfirmRow(props: ExtInlineConfirmRowProps): ReactNode {
  const { open, message, label, secondary, confirmLabel, danger, confirmVariant, busy, disabled, disabledReason, confirmation, onConfirm, onCancel } = props;
  const [focused, setFocused] = useState(false);
  if (!open) return null;
  const mismatch = confirmation ? confirmation.value !== confirmation.expected : false;
  const confirmDisabled = Boolean(busy || disabled || mismatch);
  return (
    <div role="group" aria-label={label} data-danger={danger ? "true" : undefined} data-focused={focused ? "true" : undefined}>
      <div>{message}</div>
      {secondary ? <div>{secondary}</div> : null}
      {confirmation ? (
        <label>
          {confirmation.label}
          <input value={confirmation.value} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onChange={(e) => confirmation.onChange(e.target.value)} />
        </label>
      ) : null}
      <button type="button" data-variant={confirmVariant ?? (danger ? "danger" : "primary")} disabled={confirmDisabled} title={confirmDisabled ? disabledReason : undefined} onClick={onConfirm}>
        {confirmLabel}
      </button>
      <button type="button" disabled={busy} onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

export function ExtToolbar({ children, ariaLabel }: { readonly children: ReactNode; readonly ariaLabel?: string }): ReactNode {
  return (
    <div role="toolbar" aria-label={ariaLabel}>
      {children}
    </div>
  );
}

export function ExtToolbarSpacer(): ReactNode {
  return <span data-testid="toolbar-spacer" />;
}

export function ExtToolbarDivider(): ReactNode {
  return <span role="separator" />;
}

export interface ExtPathChipProps {
  readonly path: string;
  readonly displayLabel?: string;
  readonly fill?: boolean;
  readonly tone?: "muted" | "text";
  readonly size?: "caption" | "body";
}

export function ExtPathChip({ path, displayLabel, fill, tone, size }: ExtPathChipProps): ReactNode {
  return (
    <span data-testid="ext-path-chip" data-path={path} data-fill={fill ? "true" : undefined} data-tone={tone} data-size={size} title={path}>
      {displayLabel ?? path}
    </span>
  );
}

export interface ExtCopyPillProps {
  readonly value: string;
  readonly label?: string;
  readonly title?: string;
  readonly tone?: "neutral" | "accent" | "ok" | "warn";
  readonly onActivate?: () => void;
}

export function ExtCopyPill({ value, label, title, tone, onActivate }: ExtCopyPillProps): ReactNode {
  return (
    <button type="button" data-copy-value={value} data-tone={tone} title={title ?? value} onClick={onActivate}>
      {label ?? value}
    </button>
  );
}

export type ExtLogStream = "stdout" | "stderr" | "system";
export type ExtLogEntryKind = "log" | "gap" | "restart";

export interface ExtLogEntryInput {
  readonly seq?: number;
  readonly stream?: ExtLogStream;
  readonly text: string;
  readonly ts?: number | string;
  readonly epoch?: number;
  readonly kind?: ExtLogEntryKind;
}

export type ExtLogViewLineInput = string | ExtLogEntryInput;

export interface ExtLogViewProps {
  readonly lines?: readonly ExtLogViewLineInput[];
  readonly mode?: "stream" | "compact";
  readonly showToolbar?: boolean;
  readonly defaultWrap?: boolean;
  readonly defaultFollow?: boolean;
  readonly maxExpanded?: number;
  readonly toolbarLeading?: ReactNode;
  readonly toolbarTrailing?: ReactNode;
  readonly empty?: ReactNode;
  readonly className?: string;
  readonly ariaLabel?: string;
}

export function ExtLogView({ lines, ariaLabel, empty, className }: ExtLogViewProps): ReactNode {
  const entries = lines ?? [];
  if (entries.length === 0 && empty) return <div className={className}>{empty}</div>;
  return (
    <pre aria-label={ariaLabel} className={className}>
      {entries.map((line, idx) =>
        typeof line === "string" ? (
          <span key={idx} data-testid="log-line">
            {line}
            {idx < entries.length - 1 ? "\n" : ""}
          </span>
        ) : (
          <span
            key={line.seq ?? idx}
            data-testid="log-line"
            data-seq={line.seq}
            data-stream={line.stream}
            data-ts={line.ts !== undefined ? String(line.ts) : undefined}
          >
            {line.ts !== undefined ? `${String(line.ts)} ` : ""}
            {line.text}
            {idx < entries.length - 1 ? "\n" : ""}
          </span>
        ),
      )}
    </pre>
  );
}
