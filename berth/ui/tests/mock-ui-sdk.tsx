import { useState, type ReactNode } from "react";
import type { ExtBannerError } from "./mock-ui-sdk-v11";

export * from "./mock-ui-sdk-v11";

export const SDK_MAJOR = 1;
export const SDK_VERSION = "1.1.0";

export interface ExtButtonProps {
  readonly children: ReactNode;
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly busy?: boolean;
  readonly title?: string;
  readonly expanded?: boolean;
  readonly icon?: string;
  readonly variant?: "primary" | "secondary" | "danger" | "danger-solid" | "ghost";
  readonly size?: "sm" | "md" | "lg";
}

export function ExtButton({ children, onClick, disabled, disabledReason, busy, title, expanded }: ExtButtonProps): ReactNode {
  const isDisabled = Boolean(disabled || busy);
  return (
    <button type="button" disabled={isDisabled} title={isDisabled ? (disabledReason ?? title) : title} aria-expanded={expanded} onClick={onClick}>
      {children}
    </button>
  );
}

export interface ExtIconButtonProps {
  readonly icon: string;
  readonly label: string;
  readonly shortcut?: string;
  readonly tooltipPlacement?: "auto" | "bottom" | "top" | "right";
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly busy?: boolean;
  readonly spinning?: boolean;
  readonly pressed?: boolean;
  readonly expanded?: boolean;
  readonly hasPopup?: "menu" | "dialog" | "listbox" | "tree" | "grid" | boolean;
  readonly onClick: (event?: { stopPropagation?: () => void }) => void;
}

export function ExtIconButton(props: ExtIconButtonProps): ReactNode {
  const { label, disabled, disabledReason, busy, pressed, expanded, hasPopup, onClick } = props;
  return (
    <button
      type="button"
      aria-label={label}
      title={disabledReason ?? label}
      disabled={Boolean(disabled || busy)}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-haspopup={hasPopup}
      onClick={(e) => onClick(e)}
    />
  );
}

export interface ExtBannerProps {
  readonly error: ExtBannerError | null;
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
}

export function ExtBanner({ error, onDismiss, dismissLabel }: ExtBannerProps): ReactNode {
  if (!error) return null;
  return (
    <div data-testid="ext-banner" data-kind={error.kind}>
      <span>{error.message}</span>
      {onDismiss ? (
        <button type="button" onClick={onDismiss}>
          {dismissLabel ?? "Dismiss"}
        </button>
      ) : null}
    </div>
  );
}

export function ExtStatusBadge({ label, tone, tooltip }: { readonly label: string; readonly tone: string; readonly tooltip?: string }): ReactNode {
  return (
    <span data-tone={tone} title={tooltip}>
      {label}
    </span>
  );
}

export interface ExtMetricStripItem {
  readonly metricKey: string;
  readonly label: string;
  readonly value: string;
  readonly unit?: string;
  readonly sub?: string;
  readonly tone?: "ok" | "warn" | "danger" | "neutral";
  readonly progressPct?: number;
  readonly state?: "ready" | "pending" | "paused" | "unsupported";
  readonly pausedReason?: string;
  readonly spark?: readonly (number | null)[];
  readonly onClick?: () => void;
}

export interface ExtMetricStripProps {
  readonly items: readonly ExtMetricStripItem[];
  readonly ariaLabel?: string;
  readonly minTier?: "S" | "M" | "L" | "XL";
  readonly emptyHint?: { readonly missing: string; readonly reason: string; readonly next: string };
}

export function ExtMetricStrip({ items, ariaLabel, emptyHint }: ExtMetricStripProps): ReactNode {
  if (items.length === 0 && emptyHint) {
    return (
      <div data-testid="metric-strip" aria-label={ariaLabel}>
        <span>{emptyHint.missing}</span>
        <span>{emptyHint.reason}</span>
        <span>{emptyHint.next}</span>
      </div>
    );
  }
  return (
    <div data-testid="metric-strip" aria-label={ariaLabel}>
      {items.map((item) => (
        <div key={item.metricKey} data-metric-key={item.metricKey} data-tone={item.tone} data-state={item.state} data-progress-pct={item.progressPct} title={item.pausedReason} onClick={item.onClick}>
          <span>{item.label}</span>
          <span>{item.value}</span>
          {item.unit ? <span>{item.unit}</span> : null}
          {item.sub ? <span>{item.sub}</span> : null}
          {item.progressPct !== undefined ? <div role="progressbar" aria-valuenow={item.progressPct} aria-valuemin={0} aria-valuemax={100} /> : null}
        </div>
      ))}
    </div>
  );
}

export interface ExtDataTableSort {
  readonly key: string;
  readonly dir: "asc" | "desc";
}

export interface ExtDataTableColumn<T> {
  readonly key: string;
  readonly header?: ReactNode;
  readonly render?: (row: T) => ReactNode;
  readonly sortValue?: (row: T) => string | number;
  readonly align?: "left" | "right";
  readonly width?: string;
  readonly mono?: boolean;
}

export interface ExtDataTableProps<T> {
  readonly rows: readonly T[];
  readonly columns: readonly ExtDataTableColumn<T>[];
  readonly getRowId: (row: T) => string;
  readonly rowActions?: (row: T) => ReactNode;
  readonly empty?: ReactNode;
  readonly hideHeaderWhenEmpty?: boolean;
  readonly sort?: ExtDataTableSort;
  readonly onSortChange?: (sort: ExtDataTableSort) => void;
  readonly expandedRowRender?: (row: T) => ReactNode;
  readonly expandedRowIds?: ReadonlySet<string>;
  readonly defaultExpandedRowIds?: readonly string[];
  readonly onExpandedRowIdsChange?: (ids: ReadonlySet<string>) => void;
  readonly isRowExpandable?: (row: T) => boolean;
  readonly expandRowLabel?: (row: T, expanded: boolean) => string;
  readonly ariaLabel?: string;
}

export function ExtDataTable<T>(props: ExtDataTableProps<T>): ReactNode {
  const { rows, columns, getRowId, rowActions, empty, hideHeaderWhenEmpty, sort, onSortChange, expandedRowRender, expandedRowIds, defaultExpandedRowIds, onExpandedRowIdsChange, isRowExpandable, expandRowLabel, ariaLabel } = props;
  const [internalExpanded, setInternalExpanded] = useState<Set<string>>(() => new Set(defaultExpandedRowIds ?? []));
  const activeExpanded = expandedRowIds ?? internalExpanded;

  const toggleExpand = (rowId: string) => {
    const next = new Set(activeExpanded);
    if (next.has(rowId)) next.delete(rowId);
    else next.add(rowId);
    if (!expandedRowIds) setInternalExpanded(next);
    onExpandedRowIdsChange?.(next);
  };

  const handleSortClick = (col: ExtDataTableColumn<T>) => {
    if (!onSortChange || !col.sortValue) return;
    onSortChange({ key: col.key, dir: sort?.key === col.key && sort.dir === "asc" ? "desc" : "asc" });
  };

  if (rows.length === 0) {
    return (
      <div data-testid="ext-table" aria-label={ariaLabel}>
        {!hideHeaderWhenEmpty ? <div data-testid="ext-table-header">{columns.map((col) => <span key={col.key}>{col.header}</span>)}</div> : null}
        {empty ?? null}
      </div>
    );
  }

  return (
    <div data-testid="ext-table" aria-label={ariaLabel}>
      <div data-testid="ext-table-header">
        {columns.map((col) =>
          col.sortValue && onSortChange ? (
            <button key={col.key} type="button" data-sort-dir={sort?.key === col.key ? sort.dir : undefined} onClick={() => handleSortClick(col)}>
              {col.header ?? col.key}
            </button>
          ) : (
            <span key={col.key}>{col.header}</span>
          ),
        )}
      </div>
      {rows.map((row) => {
        const rowId = getRowId(row);
        const canExpand = Boolean(expandedRowRender) && (!isRowExpandable || isRowExpandable(row));
        const isExpanded = canExpand && activeExpanded.has(rowId);
        return (
          <div key={rowId} data-row-id={rowId}>
            <div>
              {canExpand ? (
                <button type="button" aria-expanded={isExpanded} aria-label={expandRowLabel ? expandRowLabel(row, isExpanded) : isExpanded ? "Collapse" : "Expand"} onClick={() => toggleExpand(rowId)}>
                  {isExpanded ? "-" : "+"}
                </button>
              ) : null}
              {columns.map((col) => <span key={col.key}>{col.render ? col.render(row) : null}</span>)}
              {rowActions ? rowActions(row) : null}
            </div>
            {isExpanded && expandedRowRender ? <div data-testid={`ext-table-expanded-${rowId}`}>{expandedRowRender(row)}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

export interface ExtEmptyStateProps {
  readonly summary: string;
  readonly title?: string;
  readonly description?: ReactNode;
  readonly icon?: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
}

export function ExtEmptyState({ summary, title, description, actionLabel, onAction, actions, children }: ExtEmptyStateProps): ReactNode {
  return (
    <div>
      {title ? <h4>{title}</h4> : null}
      <div>{summary}</div>
      {description ? <div>{description}</div> : null}
      {actionLabel && onAction ? <button type="button" onClick={onAction}>{actionLabel}</button> : null}
      {actions}
      {children}
    </div>
  );
}

export function ExtDisclosure({ title, children }: { readonly title: string; readonly children: ReactNode }): ReactNode {
  return (
    <div>
      <div>{title}</div>
      {children}
    </div>
  );
}

export function ExtInspectorSection({ title, meta, children }: { readonly title: string; readonly meta?: ReactNode; readonly children: ReactNode }): ReactNode {
  return (
    <section>
      <h4>{title}</h4>
      {meta ? <div>{meta}</div> : null}
      {children}
    </section>
  );
}

export function ExtKeyValueRow({ label, value, copyValue, end }: { readonly label: string; readonly value: ReactNode; readonly copyValue?: string; readonly end?: ReactNode }): ReactNode {
  return (
    <div>
      <span>{label}</span>
      <span>{value}</span>
      {copyValue ? <button type="button" data-copy-value={copyValue} aria-label={label}>Copy</button> : null}
      {end}
    </div>
  );
}

export function ExtSegmented<T extends string>({ options, value, onChange, ariaLabel }: { readonly options: ReadonlyArray<{ readonly value: T; readonly label: string; readonly count?: number | string }>; readonly value?: T; readonly onChange: (next: T) => void; readonly ariaLabel?: string }): ReactNode {
  return (
    <div role="tablist" aria-label={ariaLabel}>
      {options.map((opt) => (
        <button key={opt.value} type="button" role="tab" aria-selected={value !== undefined ? opt.value === value : undefined} onClick={() => onChange(opt.value)}>
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function ExtSelect<T extends string>({ label, value, options, onChange, disabled }: { readonly label: string; readonly value: T; readonly options: ReadonlyArray<{ readonly value: T; readonly label: string }>; readonly onChange: (next: T) => void; readonly disabled?: boolean }): ReactNode {
  return (
    <label>
      {label}
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
      </select>
    </label>
  );
}

export interface ExtTextFieldProps {
  readonly value?: string | number;
  readonly defaultValue?: string | number;
  readonly type?: "text" | "password" | "number" | "url" | "email" | "search";
  readonly variant?: "solid" | "dashed";
  readonly mono?: boolean;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly required?: boolean;
  readonly id?: string;
  readonly name?: string;
  readonly min?: number | string;
  readonly max?: number | string;
  readonly step?: number | string;
  readonly maxLength?: number;
  readonly autoComplete?: string;
  readonly inputMode?: "none" | "text" | "tel" | "url" | "email" | "numeric" | "decimal" | "search";
  readonly spellCheck?: boolean;
  readonly className?: string;
  readonly label?: string;
  readonly onChange?: (event: { target: { value: string }; currentTarget: { value: string } }) => void;
  readonly onKeyDown?: (event: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault: () => void }) => void;
  readonly onBlur?: () => void;
  readonly "aria-label"?: string;
  readonly "aria-invalid"?: boolean;
}

export function ExtTextField(props: ExtTextFieldProps): ReactNode {
  const { value, defaultValue, type = "text", placeholder, disabled, readOnly, required, id, name, min, max, step, maxLength, autoComplete, inputMode, spellCheck, className, label, onChange, onKeyDown, onBlur } = props;
  const input = (
    <input
      id={id}
      name={name}
      type={type}
      value={value}
      defaultValue={defaultValue}
      placeholder={placeholder}
      disabled={disabled}
      readOnly={readOnly}
      required={required}
      min={min}
      max={max}
      step={step}
      maxLength={maxLength}
      autoComplete={autoComplete}
      inputMode={inputMode}
      spellCheck={spellCheck}
      className={className}
      aria-label={props["aria-label"]}
      aria-invalid={props["aria-invalid"]}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      onChange={(e) => onChange?.({ target: { value: e.target.value }, currentTarget: { value: e.target.value } })}
    />
  );
  return label ? <label htmlFor={id}><span>{label}</span>{input}</label> : input;
}

export interface ExtTextAreaProps {
  readonly value?: string;
  readonly onChange?: (event: { target: { value: string }; currentTarget: { value: string } }) => void;
  readonly onKeyDown?: (event: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; preventDefault: () => void }) => void;
  readonly placeholder?: string;
  readonly readOnly?: boolean;
  readonly disabled?: boolean;
  readonly rows?: number;
  readonly id?: string;
  readonly name?: string;
  readonly className?: string;
  readonly "aria-label"?: string;
}

export function ExtTextArea(props: ExtTextAreaProps): ReactNode {
  const { value, onChange, onKeyDown, placeholder, readOnly, disabled, rows, id, name, className } = props;
  return (
    <textarea
      id={id}
      name={name}
      rows={rows}
      className={className}
      aria-label={props["aria-label"]}
      placeholder={placeholder}
      readOnly={readOnly}
      disabled={disabled}
      value={value ?? ""}
      onKeyDown={onKeyDown}
      onChange={(e) => onChange?.({ target: { value: e.target.value }, currentTarget: { value: e.target.value } })}
    />
  );
}

export function ExtSwitch({ checked, onChange, label, disabled, disabledReason }: { readonly checked: boolean; readonly onChange: (next: boolean) => void; readonly label: string; readonly disabled?: boolean; readonly disabledReason?: string }): ReactNode {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} title={disabled ? disabledReason : undefined} onClick={() => onChange(!checked)}>
      {label}
    </button>
  );
}

export function ExtCheckbox({ checked, onChange, label, caption, disabled, disabledReason, className }: { readonly checked: boolean; readonly onChange: (next: boolean) => void; readonly label: string; readonly caption?: ReactNode; readonly disabled?: boolean; readonly disabledReason?: string; readonly className?: string }): ReactNode {
  return (
    <label className={className} title={disabled ? disabledReason : undefined}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
      {caption ? <span>{caption}</span> : null}
    </label>
  );
}

export function ExtSlider({ value, min, max, step, label, unit, disabled, onChange, onCommit }: { readonly value: number; readonly min: number; readonly max: number; readonly step?: number; readonly label: string; readonly unit?: string; readonly disabled?: boolean; readonly onChange?: (next: number) => void; readonly onCommit?: (next: number) => void }): ReactNode {
  return (
    <div>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange?.(Number(e.target.value))}
        onMouseUp={(e) => onCommit?.(Number(e.currentTarget.value))}
        onKeyUp={(e) => onCommit?.(Number(e.currentTarget.value))}
      />
      {unit ? <span>{unit}</span> : null}
    </div>
  );
}

export function ExtSettingRow({ id, focused, title, hint, description, help, children }: { readonly id?: string; readonly focused?: boolean; readonly title: ReactNode; readonly hint?: ReactNode; readonly description?: ReactNode; readonly help?: ReactNode; readonly children: ReactNode }): ReactNode {
  return (
    <div id={id} data-testid="ext-setting-row" data-focused={focused ? "true" : undefined}>
      <div>
        <div>{title}</div>
        {hint ? <div>{hint}</div> : null}
        {description ? <div>{description}</div> : null}
        {help ? <div>{help}</div> : null}
      </div>
      <div>{children}</div>
    </div>
  );
}

export function ExtFormRow({ label, children, layout, htmlFor }: { readonly label: ReactNode; readonly children: ReactNode; readonly labelWidth?: number | string; readonly layout?: "auto" | "inline" | "stack"; readonly htmlFor?: string }): ReactNode {
  return (
    <div data-testid="ext-form-row" data-layout={layout}>
      <label htmlFor={htmlFor}>{label}</label>
      <div>{children}</div>
    </div>
  );
}

export function ExtFormPair({ children, secondaryLabel, secondary, secondaryHtmlFor }: { readonly children: ReactNode; readonly secondaryLabel: ReactNode; readonly secondary: ReactNode; readonly secondaryWidth?: number | string; readonly secondaryHtmlFor?: string }): ReactNode {
  return (
    <div data-testid="ext-form-pair">
      <div>{children}</div>
      <div>
        <label htmlFor={secondaryHtmlFor}>{secondaryLabel}</label>
        {secondary}
      </div>
    </div>
  );
}

export function ExtTagPill({ label, tone }: { readonly label: string; readonly tone?: string }): ReactNode {
  return <span data-tag-tone={tone ?? "neutral"}>{label}</span>;
}

export function ExtCallout({ title, children, actions }: { readonly title?: ReactNode; readonly children: ReactNode; readonly actions?: ReactNode }): ReactNode {
  return (
    <div data-testid="ext-callout">
      {title ? <strong>{title}</strong> : null}
      <div>{children}</div>
      {actions}
    </div>
  );
}

export function ExtStageProgressBar({ total, done, label }: { readonly total: number; readonly done: number; readonly label?: string }): ReactNode {
  return <div data-testid="ext-stage-progress" data-done={done} data-total={total}>{label}</div>;
}

export function ExtSearchField({ value, onChange, placeholder, label }: { readonly value: string; readonly onChange: (next: string) => void; readonly placeholder?: string; readonly label?: string }): ReactNode {
  return <input aria-label={label} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />;
}

export function ExtFilterBar<T extends string>({ options, onChange }: { readonly options: ReadonlyArray<{ readonly value: T; readonly label: string }>; readonly onChange: (next: T) => void }): ReactNode {
  return <div>{options.map((opt) => <button key={opt.value} type="button" onClick={() => onChange(opt.value)}>{opt.label}</button>)}</div>;
}

export function ExtDecisionCard({ title, summary, actions, checked, onCheckedChange }: { readonly title: ReactNode; readonly summary?: ReactNode; readonly actions?: ReactNode; readonly checked?: boolean; readonly onCheckedChange?: (checked: boolean) => void }): ReactNode {
  return (
    <div>
      <div>{title}</div>
      {summary ? <div>{summary}</div> : null}
      {onCheckedChange ? <input type="checkbox" checked={Boolean(checked)} onChange={(e) => onCheckedChange(e.target.checked)} /> : null}
      {actions}
    </div>
  );
}

export function ExtQuoteCard({ title, actions, children }: { readonly title: ReactNode; readonly actions?: ReactNode; readonly children?: ReactNode }): ReactNode {
  return (
    <div>
      <h4>{title}</h4>
      {actions}
      {children}
    </div>
  );
}

export function ExtConfirmDialog({ open, title, consequence, confirmLabel, cancelLabel, onConfirm, onCancel }: { readonly open: boolean; readonly title: string; readonly consequence?: ReactNode; readonly confirmLabel: string; readonly cancelLabel?: string; readonly onConfirm: () => void; readonly onCancel: () => void }): ReactNode {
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
