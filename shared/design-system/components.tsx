import { createContext, type ComponentChildren, type JSX } from "preact";
import { createPortal } from "preact/compat";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "preact/hooks";
import { normalizeUiLang, type UiLang } from "./errors";
import {
  computeNextFocusIndex,
  feedbackStore,
  formatStepperTitle,
  hasActiveTopPopover,
  isMaskedPlaceholder,
  resolveCopyText,
  type FeedbackMessage,
  type FeedbackTone,
} from "./feedback";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconMinus,
  IconPlus,
  IconClose,
  IconUpload,
  IconSpinner,
} from "./icons";
import {
  createOverlayStack,
  decideOverlayClose,
  type OverlayCloseSource,
} from "./overlay-policy";

export function useFeedbackStore() {
  const [, setTick] = useState(0);
  useEffect(() => feedbackStore.subscribe(() => setTick((t) => t + 1)), []);
  return feedbackStore;
}

export interface ButtonProps
  extends Omit<JSX.IntrinsicElements["button"], "loading" | "icon"> {
  variant?: "secondary" | "primary" | "danger" | "ghost";
  size?: "sm" | "md";
  icon?: ComponentChildren;
  busy?: boolean;
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
  children?: ComponentChildren;
}

export function Button({
  variant = "secondary",
  size = "md",
  icon,
  busy = false,
  disabled = false,
  type = "button",
  class: className,
  children,
  ...rest
}: ButtonProps) {
  const classes = [
    variant !== "secondary" ? variant : "",
    size === "sm" ? "sm" : "",
    typeof className === "string" ? className : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      {...rest}
      type={type}
      class={classes || undefined}
      disabled={disabled || busy}
      aria-busy={busy ? "true" : undefined}
    >
      {busy ? <IconSpinner size={14} /> : icon ? icon : null}
      {children}
    </button>
  );
}

export function CopyButton({
  text,
  getText,
  label,
  copiedLabel,
  variant = "secondary",
  size = "md",
  disabled = false,
  lang,
}: {
  text: string;
  getText?: () => Promise<string | undefined>;
  label?: string;
  copiedLabel?: string;
  variant?: "secondary" | "primary" | "ghost";
  size?: "sm" | "md";
  disabled?: boolean;
  lang?: string | null;
}) {
  const [copyState, setCopyState] = useState<
    "idle" | "copied" | "unavailable" | "failed"
  >("idle");
  const [copying, setCopying] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const en = normalizeUiLang(lang) === "en";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const flashState = (next: "copied" | "unavailable" | "failed", ms: number) => {
    setCopyState(next);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (mountedRef.current) setCopyState("idle");
    }, ms);
  };

  const staticAllowed = Boolean(text && !isMaskedPlaceholder(text));
  const statusTitle =
    copyState === "unavailable"
      ? en
        ? "Value unavailable to copy."
        : "暂时无法复制真实内容。"
      : copyState === "failed"
        ? en
          ? "Copy failed."
          : "复制失败。"
        : undefined;

  return (
    <Button
      variant={variant}
      size={size}
      busy={copying}
      disabled={disabled || (!getText && !staticAllowed)}
      data-copy-state={copyState !== "idle" ? copyState : undefined}
      title={statusTitle}
      icon={copyState === "copied" ? <IconCheck size={14} /> : <IconCopy size={14} />}
      onClick={async () => {
        if (copying) return;
        let valueToCopy: string | undefined;
        try {
          if (getText) {
            setCopying(true);
            valueToCopy = await getText();
          } else {
            valueToCopy = text;
          }
          if (!valueToCopy || isMaskedPlaceholder(valueToCopy)) {
            if (mountedRef.current) flashState("unavailable", 2000);
            return;
          }
          await navigator.clipboard.writeText(valueToCopy);
          if (!mountedRef.current) return;
          flashState("copied", 1600);
        } catch {
          if (mountedRef.current) flashState("failed", 2000);
        } finally {
          if (mountedRef.current) setCopying(false);
        }
      }}
    >
      {copyState === "copied"
        ? copiedLabel || (en ? "Copied" : "已复制")
        : copyState === "unavailable"
          ? en
            ? "Unavailable"
            : "无法复制"
          : copyState === "failed"
            ? en
              ? "Copy failed"
              : "复制失败"
            : label || (en ? "Copy" : "复制")}
    </Button>
  );
}

export interface FieldProps {
  label: ComponentChildren;
  hint?: ComponentChildren;
  error?: string;
  class?: string;
  children: ComponentChildren;
}

export function Field({
  label,
  hint,
  error,
  class: className,
  children,
}: FieldProps) {
  return (
    <label class={["field", className].filter(Boolean).join(" ")}>
      <span class="field-label-text">{label}</span>
      {children}
      {error ? (
        <span class="field-error" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span class="field-hint">{hint}</span>
      ) : null}
    </label>
  );
}

export type TextInputProps = {
  id?: string;
  name?: string;
  type?: "text" | "password" | "url" | "search" | "number" | "email" | "file";
  value?: string | number;
  placeholder?: string;
  autocomplete?: string;
  inputMode?: string;
  maxLength?: number;
  min?: number | string;
  max?: number | string;
  step?: number | string;
  list?: string;
  accept?: string;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  class?: string;
  "aria-label"?: string;
  "data-transient"?: boolean;
  label?: ComponentChildren;
  hint?: ComponentChildren;
  error?: string;
  onValueInput?: (value: string, event: Event) => void;
  onChange?: (event: Event) => void;
  onBlur?: (event: FocusEvent) => void;
};

export function TextInput({
  label,
  hint,
  error,
  onValueInput,
  ...rest
}: TextInputProps) {
  const control = (
    <input
      {...(rest as Record<string, unknown>)}
      aria-invalid={error ? "true" : undefined}
      onInput={(e) => {
        onValueInput?.((e.currentTarget as HTMLInputElement).value, e);
      }}
    />
  );
  if (!label) {
    if (!error && !hint) return control;
    return (
      <div class="field field-bare">
        {control}
        {error ? (
          <span class="field-error" role="alert">
            {error}
          </span>
        ) : hint ? (
          <span class="field-hint">{hint}</span>
        ) : null}
      </div>
    );
  }
  return (
    <Field label={label} hint={hint} error={error}>
      {control}
    </Field>
  );
}

export function NumberStepper({
  label,
  name,
  en,
  unit,
  min,
  max,
  step = 1,
  value,
  disabled,
  error,
  onValueInput,
}: {
  label?: string;
  name?: string;
  en: boolean;
  unit?: string;
  min: number;
  max?: number;
  step?: number;
  value: number | string;
  disabled?: boolean;
  error?: string;
  onValueInput: (raw: string) => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const shown = editing ?? String(value);
  const adjust = (direction: number) => {
    const field = input.current;
    if (!field) return;
    if (direction > 0) field.stepUp();
    else field.stepDown();
    setEditing(null);
    onValueInput(field.value);
  };
  const title = label ?? name;
  return (
    <div class={label ? "field" : "ds-number-field"}>
      {label && <label for={id}>{label}</label>}
      <div class="ds-stepper">
        <button
          type="button"
          class="ds-tool"
          title={formatStepperTitle("decrease", title, en)}
          aria-label={formatStepperTitle("decrease", title, en)}
          disabled={disabled || (shown !== "" && Number(shown) <= min)}
          onClick={() => adjust(-1)}
        >
          <IconMinus size={14} />
        </button>
        <input
          ref={input}
          id={id}
          type="number"
          min={min}
          max={max}
          step={step}
          value={shown}
          disabled={disabled}
          aria-label={name}
          aria-invalid={!!error}
          aria-describedby={error ? `${id}-error` : undefined}
          onInput={(event) => {
            const raw = event.currentTarget.value;
            setEditing(raw);
            onValueInput(raw);
          }}
          onBlur={() => setEditing(null)}
        />
        {unit && <span class="ds-unit">{unit}</span>}
        <button
          type="button"
          class="ds-tool"
          title={formatStepperTitle("increase", title, en)}
          aria-label={formatStepperTitle("increase", title, en)}
          disabled={
            disabled ||
            (shown !== "" && max !== undefined && Number(shown) >= max)
          }
          onClick={() => adjust(1)}
        >
          <IconPlus size={14} />
        </button>
      </div>
      {error && (
        <span id={`${id}-error`} class="field-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

export function Slider({
  label,
  value,
  min,
  max,
  step,
  unit,
  disabled,
  onValueInput,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  disabled?: boolean;
  onValueInput: (value: number) => void;
}) {
  const id = useId();
  const formatted = unit ? `${value} ${unit}` : String(value);
  return (
    <div class="field ds-slider">
      <div class="ds-slider-caption">
        <label for={id}>{label}</label>
        <span aria-hidden="true">{formatted}</span>
      </div>
      <input
        id={id}
        type="range"
        value={value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        aria-valuetext={formatted}
        style={{ "--progress": `${(100 * (value - min)) / (max - min)}%` }}
        onInput={(event) => onValueInput(event.currentTarget.valueAsNumber)}
      />
    </div>
  );
}

export function FilePickerButton({
  file,
  onSelect,
  accept,
  disabled,
  label,
  en,
}: {
  file: File | null;
  onSelect: (file: File | null) => void;
  accept: string;
  disabled?: boolean;
  label: string;
  en: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <div class="field">
      <span>{label}</span>
      <div class="ds-picker">
        <input
          hidden
          ref={input}
          type="file"
          accept={accept}
          disabled={disabled}
          onChange={(event) => {
            const selected = event.currentTarget.files?.[0];
            if (selected) onSelect(selected);
            event.currentTarget.value = "";
          }}
        />
        <button
          type="button"
          ref={trigger}
          disabled={disabled}
          aria-label={label}
          onClick={() => input.current?.click()}
        >
          <IconUpload size={15} />
          {en ? "Choose file" : "选择文件"}
        </button>
        {file && (
          <span class="ds-file-badge">
            <span title={file.name}>{file.name}</span>
            <button
              class="ds-tool"
              type="button"
              disabled={disabled}
              title={en ? "Clear selected file" : "清除所选文件"}
              onClick={() => {
                onSelect(null);
                trigger.current?.focus();
              }}
            >
              <IconClose size={14} />
            </button>
          </span>
        )}
      </div>
    </div>
  );
}

export function SearchInput({
  value,
  onValueInput,
  placeholder,
  en,
}: {
  value: string;
  onValueInput: (value: string) => void;
  placeholder: string;
  en: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div class="ds-search">
      <input
        type="search"
        ref={input}
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        onInput={(event) => onValueInput(event.currentTarget.value)}
      />
      {value && (
        <button
          class="ds-tool"
          type="button"
          title={en ? "Clear search" : "清空搜索"}
          onClick={() => {
            onValueInput("");
            input.current?.focus();
          }}
        >
          <IconClose size={14} />
        </button>
      )}
    </div>
  );
}

export interface TextareaProps
  extends Omit<JSX.IntrinsicElements["textarea"], "onInput"> {
  label?: ComponentChildren;
  hint?: ComponentChildren;
  error?: string;
  onValueInput?: (value: string, event: Event) => void;
}

export function Textarea({
  label,
  hint,
  error,
  onValueInput,
  ...rest
}: TextareaProps) {
  const control = (
    <textarea
      {...rest}
      aria-invalid={error ? "true" : undefined}
      onInput={(e) => {
        onValueInput?.((e.currentTarget as HTMLTextAreaElement).value, e);
      }}
    />
  );
  if (!label) {
    if (!error && !hint) return control;
    return (
      <div class="field field-bare">
        {control}
        {error ? (
          <span class="field-error" role="alert">
            {error}
          </span>
        ) : hint ? (
          <span class="field-hint">{hint}</span>
        ) : null}
      </div>
    );
  }
  return (
    <Field label={label} hint={hint} error={error}>
      {control}
    </Field>
  );
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  title?: string;
}

export type SelectProps = {
  id?: string;
  name?: string;
  value?: string;
  disabled?: boolean;
  required?: boolean;
  class?: string;
  "aria-label"?: string;
  "data-transient"?: boolean;
  label?: ComponentChildren;
  hint?: ComponentChildren;
  error?: string;
  options: SelectOption[];
  onValueChange?: (value: string, event: Event) => void;
};

export function Select({
  label,
  hint,
  error,
  options,
  value,
  onValueChange,
  ...rest
}: SelectProps) {
  const control = (
    <span class="ds-select-wrap">
      <select
        {...rest}
        value={value}
        aria-invalid={error ? "true" : undefined}
        onChange={(e) => {
          onValueChange?.((e.currentTarget as HTMLSelectElement).value, e);
        }}
      >
        {options.map((opt) => (
          <option
            key={opt.value}
            value={opt.value}
            disabled={opt.disabled}
            title={opt.title}
          >
            {opt.label}
          </option>
        ))}
      </select>
      <IconChevronDown size={14} class="ds-select-arrow" />
    </span>
  );
  if (!label) {
    if (!error && !hint) return control;
    return (
      <div class="field field-bare">
        {control}
        {error ? (
          <span class="field-error" role="alert">
            {error}
          </span>
        ) : hint ? (
          <span class="field-hint">{hint}</span>
        ) : null}
      </div>
    );
  }
  return (
    <Field label={label} hint={hint} error={error}>
      {control}
    </Field>
  );
}

export interface SelectFieldProps {
  id?: string;
  name?: string;
  value?: string;
  disabled?: boolean;
  required?: boolean;
  class?: string;
  "aria-label"?: string;
  label?: ComponentChildren;
  hint?: ComponentChildren;
  error?: string;
  children?: ComponentChildren;
  onValueChange?: (value: string, event: Event) => void;
}

export function SelectField({
  label,
  hint,
  error,
  value,
  children,
  onValueChange,
  ...rest
}: SelectFieldProps) {
  const control = (
    <span class="ds-select-wrap">
      <select
        {...rest}
        value={value}
        aria-invalid={error ? "true" : undefined}
        onChange={(e) => {
          onValueChange?.((e.currentTarget as HTMLSelectElement).value, e);
        }}
      >
        {children}
      </select>
      <IconChevronDown size={14} class="ds-select-arrow" />
    </span>
  );
  if (!label) {
    if (!error && !hint) return control;
    return (
      <div class="field field-bare">
        {control}
        {error ? (
          <span class="field-error" role="alert">
            {error}
          </span>
        ) : hint ? (
          <span class="field-hint">{hint}</span>
        ) : null}
      </div>
    );
  }
  return (
    <Field label={label} hint={hint} error={error}>
      {control}
    </Field>
  );
}

const RowLabel = createContext<string | undefined>(undefined);

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ComponentChildren;
  hint?: ComponentChildren;
  disabled?: boolean;
  disabledReason?: string;
  id?: string;
}

export function Switch({
  checked,
  onChange,
  label,
  hint,
  disabled = false,
  disabledReason,
  id,
}: SwitchProps) {
  const ownId = useId();
  const rowLabelId = useContext(RowLabel);
  const controlId = id ?? ownId;
  const disabledTitle = disabled && disabledReason ? disabledReason : undefined;
  const toggleBtn = (
    <button
      id={controlId}
      aria-labelledby={label ? `${ownId}-label` : rowLabelId}
      type="button"
      role="switch"
      aria-checked={checked ? "true" : "false"}
      disabled={disabled}
      title={disabledTitle}
      class="switch-control"
      onClick={() => !disabled && onChange(!checked)}
    >
      <span class="switch-thumb" />
    </button>
  );

  if (!label) return toggleBtn;

  return (
    <div class="switch-line" title={disabledTitle}>
      <label
        class="switch-line-text"
        for={controlId}
        style={{ cursor: disabled ? "not-allowed" : "pointer" }}
      >
        <span id={`${ownId}-label`} class="switch-line-title">
          {label}
        </span>
        {hint ? <span class="field-hint">{hint}</span> : null}
      </label>
      {toggleBtn}
    </div>
  );
}

export interface CheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ComponentChildren;
  hint?: ComponentChildren;
  disabled?: boolean;
  id?: string;
  /** 部分选中（如表头全选框在只选了部分行时）。 */
  indeterminate?: boolean;
}

export function Checkbox({
  checked,
  onChange,
  label,
  hint,
  disabled = false,
  id,
  indeterminate = false,
}: CheckboxProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate && !checked;
  }, [indeterminate, checked]);
  return (
    <div style={{ margin: "6px 0" }}>
      <label class="check">
        <span class="ds-check-box">
          <input
            ref={inputRef}
            id={id}
            type="checkbox"
            checked={checked}
            disabled={disabled}
            onChange={(e) =>
              onChange((e.currentTarget as HTMLInputElement).checked)
            }
          />
          <IconCheck size={13} />
        </span>
        <span>{label}</span>
      </label>
      {hint ? <span class="field-hint">{hint}</span> : null}
    </div>
  );
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: { value: T; label: ComponentChildren; disabled?: boolean }[];
  onChange: (next: T) => void;
  ariaLabel?: string;
}) {
  const btnRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const selectedIndex = options.findIndex((o) => o.value === value && !o.disabled);
  const fallbackIndex = options.findIndex((o) => !o.disabled);
  const tabStopIndex = selectedIndex >= 0 ? selectedIndex : fallbackIndex;

  const moveFocus = (fromIdx: number, dir: 1 | -1 | "home" | "end") => {
    const len = options.length;
    if (len === 0) return;
    let targetIdx = -1;
    if (dir === "home") {
      targetIdx = options.findIndex((o) => !o.disabled);
    } else if (dir === "end") {
      for (let i = len - 1; i >= 0; i -= 1) {
        if (!options[i].disabled) {
          targetIdx = i;
          break;
        }
      }
    } else {
      for (let step = 1; step <= len; step += 1) {
        const candidate = (fromIdx + dir * step + len) % len;
        if (!options[candidate].disabled) {
          targetIdx = candidate;
          break;
        }
      }
    }
    if (targetIdx < 0) return;
    const next = options[targetIdx];
    onChange(next.value);
    btnRefs.current[targetIdx]?.focus();
  };

  return (
    <div class="ds-segmented" role="tablist" aria-label={ariaLabel}>
      {options.map((opt, idx) => {
        const isSelected = value === opt.value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              btnRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            disabled={opt.disabled}
            aria-selected={isSelected ? "true" : "false"}
            tabIndex={idx === tabStopIndex ? 0 : -1}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") {
                e.preventDefault();
                moveFocus(idx, 1);
              } else if (e.key === "ArrowLeft") {
                e.preventDefault();
                moveFocus(idx, -1);
              } else if (e.key === "Home") {
                e.preventDefault();
                moveFocus(idx, "home");
              } else if (e.key === "End") {
                e.preventDefault();
                moveFocus(idx, "end");
              }
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function SettingGroup({
  title,
  description,
  actions,
  padded = false,
  children,
}: {
  title?: ComponentChildren;
  description?: ComponentChildren;
  actions?: ComponentChildren;
  padded?: boolean;
  children: ComponentChildren;
}) {
  const titleId = useId();
  return (
    <section
      class="setting-group"
      aria-labelledby={title ? titleId : undefined}
    >
      {title || actions ? (
        <div class="setting-group-head">
          <div>
            {title ? (
              <h2 id={titleId} class="setting-group-title">
                {title}
              </h2>
            ) : null}
            {description ? (
              <p class="setting-group-desc">{description}</p>
            ) : null}
          </div>
          {actions ? (
            <div class="actions" style={{ margin: 0 }}>
              {actions}
            </div>
          ) : null}
        </div>
      ) : null}
      <div class={padded ? "setting-card setting-card-body" : "setting-card"}>
        {children}
      </div>
    </section>
  );
}

export function SettingRow({
  title,
  description,
  error,
  controlWidth,
  vertical = false,
  children,
}: {
  title: ComponentChildren;
  description?: ComponentChildren;
  error?: string;
  controlWidth?: "narrow" | "medium" | "wide";
  vertical?: boolean;
  children: ComponentChildren;
}) {
  const labelId = useId();
  return (
    <div class={vertical ? "setting-row vertical" : "setting-row"}>
      <div class="setting-row-info">
        <div id={labelId} class="setting-row-title">
          {title}
        </div>
        {description ? <div class="setting-row-desc">{description}</div> : null}
        {error ? (
          <span class="field-error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
      <div
        class={["setting-row-control", controlWidth || ""]
          .filter(Boolean)
          .join(" ")}
      >
        <RowLabel.Provider value={labelId}>{children}</RowLabel.Provider>
      </div>
    </div>
  );
}

function MetricCardValue({ value }: { value: ComponentChildren }) {
  const ref = useRef<HTMLElement>(null);
  const [title, setTitle] = useState<string | undefined>(undefined);

  const syncTitle = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (el.scrollWidth > el.clientWidth) {
      const full = el.textContent?.trim();
      setTitle(full || undefined);
    } else {
      setTitle(undefined);
    }
  }, []);

  useEffect(() => {
    syncTitle();
    window.addEventListener("resize", syncTitle);
    return () => window.removeEventListener("resize", syncTitle);
  }, [value, syncTitle]);

  return (
    <strong
      ref={ref}
      class="metric-card-value"
      title={title}
      onMouseEnter={syncTitle}
    >
      {value}
    </strong>
  );
}

export function MetricGrid({
  items,
}: {
  items: {
    label: string;
    value: ComponentChildren;
    sub?: ComponentChildren;
    headerExtra?: ComponentChildren;
  }[];
}) {
  return (
    <div class="metric-grid">
      {items.map((item, idx) => (
        <div key={idx} class="metric-card">
          {item.headerExtra ? (
            <div class="metric-card-head">
              <span class="metric-card-label">{item.label}</span>
              <span class="metric-card-extra">{item.headerExtra}</span>
            </div>
          ) : (
            <span class="metric-card-label">{item.label}</span>
          )}
          <MetricCardValue value={item.value} />
          {item.sub ? <span class="metric-card-sub">{item.sub}</span> : null}
        </div>
      ))}
    </div>
  );
}

const overlayStack = createOverlayStack();
const stalePopoversByOverlay = new Map<number, Set<Element>>();
let dialogFocusStack: number[] = [];

const DIALOG_FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function snapshotOpenPopovers(): Set<Element> {
  if (typeof document === "undefined") return new Set();
  return new Set(document.querySelectorAll(".ui-popover[data-open]"));
}

function dismissOpenPopovers() {
  if (typeof document === "undefined") return;
  if (document.querySelector(".ui-popover[data-open]")) {
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  }
  window.dispatchEvent(new CustomEvent("ds:close-popovers"));
}

function hasOpenPopover(overlayId?: number) {
  if (typeof document === "undefined") return false;
  const open = Array.from(document.querySelectorAll(".ui-popover[data-open]"));
  if (!open.length) return false;
  const stale =
    overlayId !== undefined
      ? stalePopoversByOverlay.get(overlayId) ?? new Set<Element>()
      : new Set<Element>();
  return hasActiveTopPopover(open, stale);
}

/**
 * 抽屉与弹窗共用的关闭入口：登记到浮层栈，最上层才响应 Esc；
 * 返回的 requestClose(source) 按 overlay-policy 决定忽略、直接关或先确认「放弃未保存的修改？」。
 */
export function useOverlayClose({
  open,
  onClose,
  dirty = false,
  lang,
}: {
  open: boolean;
  onClose?: () => void;
  dirty?: boolean;
  lang?: string | null;
}) {
  const idRef = useRef(0);
  const confirming = useRef(false);
  const confirmIdRef = useRef<number | null>(null);
  const latest = useRef({ onClose, dirty, lang });
  latest.current = { onClose, dirty, lang };

  const requestClose = useCallback(async (source: OverlayCloseSource) => {
    const { onClose: close, dirty: isDirty, lang: l } = latest.current;
    if (confirming.current) return;
    const decision = decideOverlayClose(source, {
      dirty: isDirty,
      closable: Boolean(close),
      isTop: overlayStack.isTop(idRef.current),
      popoverOpen: hasOpenPopover(idRef.current),
    });
    if (decision === "ignore") return;
    if (decision === "confirm") {
      const en =
        normalizeUiLang(
          l ??
            (typeof document !== "undefined"
              ? document.documentElement.lang
              : null),
        ) === "en";
      confirming.current = true;
      const req = feedbackStore.enqueueConfirmRequest({
        title: en ? "Discard unsaved changes?" : "放弃未保存的修改？",
        message: en
          ? "What you entered here will not be kept."
          : "关闭后，刚才填写的内容不会保留。",
        confirmLabel: en ? "Discard" : "放弃修改",
        cancelLabel: en ? "Keep editing" : "继续编辑",
        danger: true,
        lang: en ? "en" : "zh-CN",
      });
      confirmIdRef.current = req.id;
      const discard = await req.promise;
      if (confirmIdRef.current === req.id) {
        confirmIdRef.current = null;
      }
      confirming.current = false;
      if (!discard) return;
    }
    close?.();
  }, []);

  useEffect(() => {
    if (!open) return;
    const id = overlayStack.push();
    idRef.current = id;
    stalePopoversByOverlay.set(id, snapshotOpenPopovers());
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !overlayStack.isTop(id) || hasOpenPopover(id))
        return;
      e.preventDefault();
      void requestClose("escape");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      stalePopoversByOverlay.delete(id);
      overlayStack.remove(id);
      if (confirmIdRef.current !== null) {
        const pendingId = confirmIdRef.current;
        confirmIdRef.current = null;
        confirming.current = false;
        feedbackStore.cancelConfirm(pendingId);
      }
    };
  }, [open, requestClose]);

  return requestClose;
}

export interface DialogProps {
  open: boolean;
  title: string;
  /** 不给就是必须先做选择的弹窗：没有 X，Esc 也不关。 */
  onClose?: () => void;
  /** 有未保存修改时，X 和 Esc 会先确认。 */
  dirty?: boolean;
  lang?: string | null;
  /** 传函数时拿到 requestCancel，接到弹窗里的「取消」按钮上，走同一套确认。 */
  children:
    | ComponentChildren
    | ((requestCancel: () => void) => ComponentChildren);
  labelledById?: string;
}

let nextDialogFocusId = 1;

export function Dialog({
  open,
  title,
  onClose,
  dirty,
  lang,
  children,
  labelledById,
}: DialogProps) {
  const autoId = useId();
  const headingId = labelledById ?? autoId;
  const cardRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const requestClose = useOverlayClose({ open, onClose, dirty, lang });
  const en =
    normalizeUiLang(
      lang ??
        (typeof document !== "undefined"
          ? document.documentElement.lang
          : null),
    ) === "en";

  useEffect(() => {
    if (!open) return;
    const focusId = nextDialogFocusId++;
    dialogFocusStack = [...dialogFocusStack, focusId];
    dismissOpenPopovers();
    previousFocus.current = document.activeElement as HTMLElement | null;
    const firstFocusable = cardRef.current?.querySelector<HTMLElement>(
      '.modal-body input:not(:disabled), .modal-body select:not(:disabled), .modal-body textarea:not(:disabled), .modal-body button:not(:disabled), .modal-body [tabindex]:not([tabindex="-1"])',
    );
    firstFocusable?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      if (dialogFocusStack[dialogFocusStack.length - 1] !== focusId) return;
      const card = cardRef.current;
      if (!card) return;
      const items = Array.from(card.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE)).filter(
        (el) => el.offsetParent !== null || el.getClientRects().length > 0,
      );
      if (!items.length) {
        e.preventDefault();
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      const currentIdx = active ? items.indexOf(active) : -1;
      const nextIdx = computeNextFocusIndex(currentIdx, items.length, e.shiftKey);
      if (nextIdx >= 0) {
        e.preventDefault();
        items[nextIdx].focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      dialogFocusStack = dialogFocusStack.filter((id) => id !== focusId);
      if (previousFocus.current?.isConnected) {
        previousFocus.current.focus();
      }
    };
  }, [open]);

  if (!open) return null;

  // 点遮罩不关：误点不该丢掉弹窗里的内容，只能用 X、取消或 Esc。
  // 挂到 body：页面保活容器带进场动画 transform，留在页内会让 fixed 遮罩只盖主区、弹窗偏位。
  const dialogNode = (
    <div class="modal-backdrop">
      <div
        ref={cardRef}
        class="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        data-closable={onClose ? "" : undefined}
      >
        <h2 id={headingId}>{title}</h2>
        {onClose ? (
          <button
            type="button"
            class="modal-close"
            aria-label={en ? "Close" : "关闭"}
            title={en ? "Close" : "关闭"}
            onClick={() => void requestClose("close-button")}
          >
            <IconClose size={16} />
          </button>
        ) : null}
        <div class="modal-body">
          {typeof children === "function"
            ? children(() => void requestClose("cancel"))
            : children}
        </div>
      </div>
    </div>
  );
  return typeof document !== "undefined" ? createPortal(dialogNode, document.body) : dialogNode;
}

export function ConfirmHost({ lang }: { lang?: string | null }) {
  const store = useFeedbackStore();
  const active = store.getActiveConfirm();
  const queueLen = store.getConfirmQueueLength();
  if (!active) return null;

  const uiLang: UiLang = normalizeUiLang(lang ?? active.lang);
  const en = uiLang === "en";
  const title = active.title || (en ? "Confirm action" : "确认操作");
  const cancelText = active.cancelLabel || (en ? "Cancel" : "取消");
  const confirmText = active.confirmLabel || (en ? "Continue" : "继续");

  return (
    <Dialog
      open={true}
      title={title}
      labelledById={`confirm-title-${active.id}`}
      onClose={() => store.resolveActiveConfirm(false)}
    >
      <p style={{ color: "var(--color-muted)", fontSize: "var(--font-sm)" }}>
        {active.message}
      </p>
      {queueLen > 1 ? (
        <p class="hint">
          {en
            ? `1 of ${queueLen} pending confirmations`
            : `当前第 1 / ${queueLen} 项待确认操作`}
        </p>
      ) : null}
      <div
        class="actions"
        style={{
          justifyContent: "flex-end",
          marginTop: "16px",
          marginBottom: 0,
        }}
      >
        <Button onClick={() => store.resolveActiveConfirm(false)}>
          {cancelText}
        </Button>
        <Button
          variant={active.danger ? "danger" : "primary"}
          onClick={() => store.resolveActiveConfirm(true)}
        >
          {confirmText}
        </Button>
      </div>
    </Dialog>
  );
}

const FeedbackLayer = createContext<HTMLDivElement | null>(null);

export function FloatingFeedback({
  children,
}: {
  children: ComponentChildren;
}) {
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  return (
    <FeedbackLayer.Provider value={layer}>
      {children}
      <div class="floating-feedback" ref={setLayer} />
    </FeedbackLayer.Provider>
  );
}

export function FeedbackBanner({
  scope,
  message: directMessage,
  lang,
  inline = true,
}: {
  scope?: string;
  message?: FeedbackMessage | null;
  lang?: string | null;
  inline?: boolean;
}) {
  const store = useFeedbackStore();
  const layer = useContext(FeedbackLayer);
  const item = directMessage ?? (scope ? store.getBanner(scope) : undefined);
  if (!item || !item.message) return null;

  const en = normalizeUiLang(lang) === "en";
  const isError = item.tone === "error";

  const banner = (
    <div
      class="feedback-banner"
      data-tone={item.tone}
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
    >
      <div class="feedback-banner-row">
        <div class="feedback-banner-content">
          <span>{item.message}</span>
          {item.actionLabel && item.actionHref ? (
            <>
              {" "}
              <a href={item.actionHref} target="_blank" rel="noreferrer">
                {item.actionLabel}
              </a>
            </>
          ) : null}
          {item.actionLabel && item.onAction ? (
            <>
              {" "}
              <Button variant="ghost" size="sm" onClick={item.onAction}>
                {item.actionLabel}
              </Button>
            </>
          ) : null}
        </div>
        {(inline || layer) && scope && !directMessage ? (
          <Button
            size="sm"
            variant="ghost"
            class="feedback-dismiss"
            aria-label={en ? "Dismiss notification" : "关闭消息"}
            title={en ? "Dismiss notification" : "关闭消息"}
            icon={<IconClose size={14} />}
            onClick={() => store.clearBanner(scope)}
          />
        ) : null}
      </div>
      {item.detail ? (
        <details class="feedback-details">
          <summary>
            <span>{en ? "Technical details" : "展开原始原因"}</span>
            <IconChevronRight size={14} class="ds-chevron" />
          </summary>
          <div class="ds-disclosure-body">
            <pre>{item.detail}</pre>
          </div>
        </details>
      ) : null}
    </div>
  );
  return layer && !inline ? createPortal(banner, layer) : banner;
}

function computeToastOverlayMode(): number {
  if (typeof document === "undefined") return 0;
  const drawerBackdrop = document.querySelector(".ui-drawer-backdrop:not([hidden])");
  const drawer = drawerBackdrop?.querySelector(".ui-drawer");
  if (!drawer) return 0;
  const rect = drawer.getBoundingClientRect();
  return rect.width > 0 ? Math.ceil(rect.width) : 0;
}

export function ToastViewport({ lang }: { lang?: string | null } = {}) {
  const store = useFeedbackStore();
  const toasts = store.getVisibleToasts();
  const en =
    normalizeUiLang(
      lang ?? (typeof document !== "undefined" ? document.documentElement.lang : "zh-CN"),
    ) === "en";
  const [drawerWidth, setDrawerWidth] = useState<number>(() => computeToastOverlayMode());

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => {
      const hasModal = Boolean(document.querySelector(".modal-backdrop"));
      const hasDrawer = Boolean(document.querySelector(".ui-drawer-backdrop:not([hidden])"));
      store.setOverlayOpen("modal", hasModal, "dom");
      store.setOverlayOpen("drawer", hasDrawer, "dom");
      const nextWidth = computeToastOverlayMode();
      setDrawerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "class"],
    });
    window.addEventListener("resize", sync);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", sync);
      store.setOverlayOpen("modal", false, "dom");
      store.setOverlayOpen("drawer", false, "dom");
    };
  }, [store]);

  if (!toasts.length) return null;

  const stackStyle = drawerWidth > 0 ? { right: `${drawerWidth + 18}px` } : undefined;

  return (
    <div
      class="toast-stack"
      style={stackStyle}
      aria-live="polite"
    >
      {toasts.map((item) => {
        const id = item.id as number;
        const isError = item.tone === "error";
        return (
          <div
            key={id}
            class="toast"
            data-tone={item.tone}
            role={isError ? "alert" : "status"}
            onMouseEnter={() => store.pauseToast(id)}
            onMouseLeave={() => store.resumeToast(id)}
            onFocusIn={() => store.pauseToast(id)}
            onFocusOut={() => store.resumeToast(id)}
          >
            <div class="toast-body">
              <span class="toast-message">{item.message}</span>
              {item.actionLabel && item.onAction ? (
                <Button
                  variant="ghost"
                  size="sm"
                  class="toast-action"
                  onClick={() => {
                    item.onAction?.();
                    store.dismissToast(id);
                  }}
                >
                  {item.actionLabel}
                </Button>
              ) : null}
            </div>
            <button
              type="button"
              class="toast-close"
              aria-label={en ? "Dismiss notification" : "关闭提示"}
              title={en ? "Dismiss notification" : "关闭提示"}
              onClick={() => store.dismissToast(id)}
            >
              <IconClose size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export interface VerdictMetric {
  label: string;
  value: ComponentChildren;
}

export function VerdictHero({
  title,
  description,
  tone = "neutral",
  badge,
  metrics,
  actions,
}: {
  eyebrow?: string;
  title: ComponentChildren;
  description?: ComponentChildren;
  tone?: FeedbackTone;
  badge?: ComponentChildren;
  metrics?: VerdictMetric[];
  actions?: ComponentChildren;
}) {
  return (
    <section class="verdict-hero" data-tone={tone}>
      <div class="split-head">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "10px",
            flexWrap: "wrap",
          }}
        >
          <div class="verdict-title">{title}</div>
          {badge ? badge : null}
        </div>
        {actions ? (
          <div class="actions" style={{ margin: 0 }}>
            {actions}
          </div>
        ) : null}
      </div>
      {description ? (
        <p class="muted" style={{ margin: "4px 0 0" }}>
          {description}
        </p>
      ) : null}
      {metrics && metrics.length > 0 ? (
        <div class="verdict-meta">
          {metrics.map((m, idx) => (
            <div key={idx} class="verdict-metric">
              <span>{m.label}</span>
              <strong>{m.value}</strong>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

export type StateBlockKind =
  | "loading"
  | "empty"
  | "failed"
  | "unknown"
  | "unauthorized";

export function StateBlock({
  kind,
  title,
  message,
  detail,
  retryLabel,
  onRetry,
  action,
  lang,
}: {
  kind: StateBlockKind;
  title?: string;
  message: ComponentChildren;
  detail?: string;
  retryLabel?: string;
  onRetry?: () => void;
  action?: ComponentChildren;
  lang?: string | null;
}) {
  const en = normalizeUiLang(lang) === "en";
  return (
    <div
      class="state-block"
      data-state={kind}
      role={kind === "failed" ? "alert" : "status"}
    >
      {title ? <h3>{title}</h3> : null}
      <p style={{ margin: 0 }}>{message}</p>
      {detail ? (
        <details style={{ marginTop: "10px", textAlign: "left" }}>
          <summary>
            <span>{en ? "Technical details" : "展开原始原因"}</span>
            <IconChevronRight size={14} class="ds-chevron" />
          </summary>
          <div class="ds-disclosure-body">
            <pre>{detail}</pre>
          </div>
        </details>
      ) : null}
      {onRetry || action ? (
        <div class="actions" style={{ marginTop: "12px", marginBottom: 0 }}>
          {onRetry ? (
            <Button variant="primary" onClick={onRetry}>
              {retryLabel || (en ? "Retry" : "重试")}
            </Button>
          ) : null}
          {action}
        </div>
      ) : null}
    </div>
  );
}

export function Disclosure({
  summary,
  defaultOpen = false,
  open: controlledOpen,
  onToggleOpen,
  children,
}: {
  summary: ComponentChildren;
  defaultOpen?: boolean;
  open?: boolean;
  onToggleOpen?: (open: boolean) => void;
  children: ComponentChildren;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = controlledOpen ?? uncontrolledOpen;

  return (
    <details
      class="ds-disclosure"
      open={isOpen}
      onToggle={(e) => {
        const next = (e.currentTarget as HTMLDetailsElement).open;
        if (controlledOpen === undefined) setUncontrolledOpen(next);
        onToggleOpen?.(next);
      }}
    >
      <summary>
        <span>{summary}</span>
        <IconChevronRight size={15} class="ds-chevron" />
      </summary>
      <div class="ds-disclosure-body">{children}</div>
    </details>
  );
}

export function DataList<T>({
  items,
  getKey,
  renderItem,
  emptyMessage,
  lang,
}: {
  items: readonly T[];
  getKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => ComponentChildren;
  emptyMessage: string;
  lang?: string | null;
}) {
  if (!items.length) {
    return <StateBlock kind="empty" message={emptyMessage} lang={lang} />;
  }
  return (
    <div class="rows">
      {items.map((item, index) => (
        <div key={getKey(item, index)} class="list-row">
          {renderItem(item, index)}
        </div>
      ))}
    </div>
  );
}

export function CopyField({
  label,
  value,
  masked = false,
  copyValue,
  resolveCopy,
  copyLabel,
  copiedMessage,
  lang,
}: {
  label: string;
  value: string;
  masked?: boolean;
  copyValue?: string;
  resolveCopy?: () => Promise<string | undefined>;
  copyLabel?: string;
  copiedMessage?: string;
  lang?: string | null;
}) {
  const en = normalizeUiLang(lang) === "en";
  const actualCopy = resolveCopyText({ value, masked, copyValue }) || "";
  const display =
    masked && value ? "••••••••••••••••" : value || (en ? "Unknown" : "未知");

  return (
    <div class="copy-box">
      <div class="copy-box-body">
        <span class="copy-box-label">{label}</span>
        <code>{display}</code>
      </div>
      <CopyButton
        text={actualCopy}
        getText={actualCopy ? undefined : resolveCopy}
        label={copyLabel || (en ? "Copy" : "复制")}
        copiedLabel={copiedMessage ? (en ? "Copied" : "已复制") : undefined}
        size="sm"
        lang={lang}
      />
    </div>
  );
}

export function Badge({
  tone = "neutral",
  children,
}: {
  tone?: FeedbackTone;
  children: ComponentChildren;
}) {
  return (
    <span class="badge" data-tone={tone}>
      {children}
    </span>
  );
}

export const ConfirmModal = ConfirmHost;
export const ToastHost = ToastViewport;
