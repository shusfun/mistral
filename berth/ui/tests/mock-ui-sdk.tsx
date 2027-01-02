import type { ReactNode } from "react";

export const SDK_MAJOR = 1;

export function ExtButton({
  children,
  onClick,
  disabled,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
}): ReactNode {
  return (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}

export function ExtBanner({ error }: { error: { kind: string; message: string } | null }): ReactNode {
  if (!error) return null;
  return <div data-testid="ext-banner" data-kind={error.kind}>{error.message}</div>;
}

export function ExtStatusBadge({ label, tone }: { label: string; tone: string }): ReactNode {
  return <span data-tone={tone}>{label}</span>;
}

export function ExtMetricStrip({ items }: { items: Array<{ metricKey: string; label: string; value: string }> }): ReactNode {
  return (
    <div data-testid="metric-strip">
      {items.map((item) => (
        <div key={item.metricKey}>
          <span>{item.label}</span>
          <span>{item.value}</span>
        </div>
      ))}
    </div>
  );
}

export function ExtDataTable<T>({
  rows,
  columns,
  getRowId,
  rowActions,
  empty,
}: {
  rows: T[];
  columns: Array<{ key: string; render?: (row: T) => ReactNode }>;
  getRowId: (row: T) => string;
  rowActions?: (row: T) => ReactNode;
  empty?: ReactNode;
}): ReactNode {
  if (rows.length === 0) return <>{empty ?? null}</>;
  return (
    <div data-testid="ext-table">
      {rows.map((row) => (
        <div key={getRowId(row)}>
          {columns.map((col) => (
            <span key={col.key}>{col.render ? col.render(row) : null}</span>
          ))}
          {rowActions ? rowActions(row) : null}
        </div>
      ))}
    </div>
  );
}

export function ExtEmptyState({ summary }: { summary: string }): ReactNode {
  return <div>{summary}</div>;
}

export function ExtDisclosure({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <div>
      <div>{title}</div>
      {children}
    </div>
  );
}

export function ExtInspectorSection({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <section>
      <h4>{title}</h4>
      {children}
    </section>
  );
}

export function ExtKeyValueRow({
  label,
  value,
  copyValue,
}: {
  label: string;
  value: ReactNode;
  copyValue?: string;
}): ReactNode {
  return (
    <div>
      <span>{label}</span>
      <span>{value}</span>
      {copyValue ? (
        <button type="button" data-copy-value={copyValue} aria-label={label}>
          Copy
        </button>
      ) : null}
    </div>
  );
}

export function ExtSegmented<T extends string>({
  options,
  onChange,
}: {
  options: Array<{ value: T; label: string }>;
  onChange: (next: T) => void;
}): ReactNode {
  return (
    <div>
      {options.map((opt) => (
        <button key={opt.value} type="button" onClick={() => onChange(opt.value)}>
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function ExtSelect<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (next: T) => void;
}): ReactNode {
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>{opt.label}</option>
        ))}
      </select>
    </label>
  );
}

export function ExtTextArea({
  value,
  onChange,
  onKeyDown,
  placeholder,
  readOnly,
  "aria-label": ariaLabel,
}: {
  value?: string;
  onChange?: (event: { target: { value: string }; currentTarget: { value: string } }) => void;
  onKeyDown?: (event: unknown) => void;
  placeholder?: string;
  readOnly?: boolean;
  "aria-label"?: string;
}): ReactNode {
  return (
    <textarea
      aria-label={ariaLabel}
      placeholder={placeholder}
      readOnly={readOnly}
      value={value ?? ""}
      onKeyDown={onKeyDown}
      onChange={(e) => onChange?.({ target: { value: e.target.value }, currentTarget: { value: e.target.value } })}
    />
  );
}

export function ExtSwitch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}): ReactNode {
  return (
    <label>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

export function ExtTagPill({ label, tone }: { label: string; tone?: string }): ReactNode {
  return <span data-tag-tone={tone ?? "neutral"}>{label}</span>;
}

export function ExtCopyPill({ value, label }: { value: string; label?: string }): ReactNode {
  return <button type="button" data-copy-value={value}>{label ?? value}</button>;
}

export function ExtCallout({
  title,
  children,
  actions,
}: {
  title?: string;
  children: ReactNode;
  actions?: ReactNode;
}): ReactNode {
  return (
    <div data-testid="ext-callout">
      {title ? <strong>{title}</strong> : null}
      <div>{children}</div>
      {actions}
    </div>
  );
}

export function ExtStageProgressBar({
  total,
  done,
  label,
}: {
  total: number;
  done: number;
  label?: string;
}): ReactNode {
  return (
    <div data-testid="ext-stage-progress" data-done={done} data-total={total}>
      {label}
    </div>
  );
}

export function ExtSearchField({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
}): ReactNode {
  return <input value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />;
}

export function ExtFilterBar<T extends string>({
  options,
  onChange,
}: {
  options: Array<{ value: T; label: string }>;
  onChange: (next: T) => void;
}): ReactNode {
  return (
    <div>
      {options.map((opt) => (
        <button key={opt.value} type="button" onClick={() => onChange(opt.value)}>
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function ExtDecisionCard({
  title,
  summary,
  actions,
  checked,
  onCheckedChange,
}: {
  title: ReactNode;
  summary?: ReactNode;
  actions?: ReactNode;
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
}): ReactNode {
  return (
    <div>
      <div>{title}</div>
      {summary ? <div>{summary}</div> : null}
      {onCheckedChange ? (
        <input type="checkbox" checked={Boolean(checked)} onChange={(e) => onCheckedChange(e.target.checked)} />
      ) : null}
      {actions}
    </div>
  );
}

export function ExtQuoteCard({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children?: ReactNode }): ReactNode {
  return (
    <div>
      <h4>{title}</h4>
      {actions}
      {children}
    </div>
  );
}

export function ExtConfirmDialog({
  open,
  title,
  consequence,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  consequence?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
}): ReactNode {
  if (!open) return null;
  return (
    <div role="dialog">
      <h4>{title}</h4>
      {consequence ? <p>{consequence}</p> : null}
      <button type="button" onClick={onConfirm}>{confirmLabel}</button>
      <button type="button" onClick={onCancel}>{cancelLabel ?? "Cancel"}</button>
    </div>
  );
}

export function ExtLogView({ lines }: { lines?: readonly unknown[] }): ReactNode {
  return <pre>{(lines ?? []).map((l) => String(l)).join("\n")}</pre>;
}
