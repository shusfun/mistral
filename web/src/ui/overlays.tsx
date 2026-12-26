// 浮层原语：抽屉、更多菜单、可搜索组合框。
// 浮层统一挂在 body 上（Portal）。层级：抽屉 < 弹窗（.modal-backdrop，含确认框）< 下拉与菜单（.ui-popover）。
import type { ComponentChildren } from "preact";
import { createPortal } from "preact/compat";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { IconChevronDown, IconClose, IconCheck, useOverlayClose } from "@shared/design-system";
import { IconMore } from "./icons";

const FOCUSABLE =
  'a[href], summary, input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * 右侧抽屉。关闭规则走共享的 useOverlayClose：点遮罩不关，只能用 X、取消或 Esc；
 * dirty 时三种方式都先确认「放弃未保存的修改？」。footer 传函数时拿到 requestCancel，接到「取消」按钮上。
 */
export function Drawer({
  open,
  title,
  description,
  onClose,
  dirty = false,
  lang,
  footer,
  children,
  width = 440,
  hidden = false,
}: {
  open: boolean;
  /** 所在页面被保活隐藏时为 true：保留草稿与挂载，但不显示、不拦截点击、不响应 Esc。 */
  hidden?: boolean;
  title: ComponentChildren;
  description?: ComponentChildren;
  onClose: () => void;
  dirty?: boolean;
  lang?: string;
  footer?: ComponentChildren | ((requestCancel: () => void) => ComponentChildren);
  children: ComponentChildren;
  width?: number;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const shown = open && !hidden;
  const requestClose = useOverlayClose({ open: shown, onClose, dirty, lang });
  const en = lang === "en";

  useEffect(() => {
    if (!shown) return;
    previous.current = document.activeElement as HTMLElement | null;
    panelRef.current?.querySelector<HTMLElement>(`.ui-drawer-body :is(${FOCUSABLE})`)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || !panelRef.current || document.querySelector(".modal-backdrop")) return;
      const items = [...panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (previous.current?.isConnected) previous.current.focus();
    };
  }, [shown]);

  if (!open) return null;
  const requestCancel = () => void requestClose("cancel");
  return createPortal(
    <div class="ui-drawer-backdrop" hidden={hidden}>
      <div
        ref={panelRef}
        class="ui-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={{ "--ui-drawer-width": `${width}px` }}
      >
        <div class="ui-drawer-head">
          <div class="ui-drawer-head-text">
            <h2 id={titleId}>{title}</h2>
            {description ? <p>{description}</p> : null}
          </div>
          <button
            type="button"
            class="ui-icon-btn ghost sm ui-drawer-close"
            aria-label={en ? "Close" : "关闭"}
            title={en ? "Close" : "关闭"}
            onClick={() => void requestClose("close-button")}
          >
            <IconClose size={16} />
          </button>
        </div>
        <div class="ui-drawer-body">{children}</div>
        {footer ? (
          <div class="ui-drawer-foot">{typeof footer === "function" ? footer(requestCancel) : footer}</div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

/** 把浮层定位到触发器下方；空间不够时翻到上方。 */
export function usePopoverPosition(
  open: boolean,
  anchor: HTMLElement | null,
  popover: HTMLElement | null,
  align: "start" | "end",
  matchWidth: boolean,
) {
  const [pos, setPos] = useState<{ top: number; left: number; width?: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    if (!open || !anchor) return;
    const update = () => {
      const r = anchor.getBoundingClientRect();
      const ph = popover?.offsetHeight || 0;
      const pw = matchWidth ? r.width : popover?.offsetWidth || 0;
      const gap = 4;
      const below = window.innerHeight - r.bottom - gap - 8;
      const above = r.top - gap - 8;
      const placeAbove = ph > below && above > below;
      const maxHeight = Math.max(160, Math.min(360, placeAbove ? above : below));
      const top = placeAbove ? r.top - gap - Math.min(ph, maxHeight) : r.bottom + gap;
      let left = align === "end" ? r.right - pw : r.left;
      left = Math.max(8, Math.min(left, window.innerWidth - pw - 8));
      setPos({ top, left, width: matchWidth ? r.width : undefined, maxHeight });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    if (ro) {
      ro.observe(anchor);
      if (popover) ro.observe(popover);
    }
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      ro?.disconnect();
    };
  }, [open, anchor, popover, align, matchWidth]);
  return pos;
}

export interface MenuItem {
  key: string;
  label: ComponentChildren;
  icon?: ComponentChildren;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export function Menu({
  label,
  items,
  trigger: customTrigger,
  triggerClass,
  text,
}: {
  label: string;
  items: MenuItem[];
  trigger?: ComponentChildren;
  triggerClass?: string;
  /** 区块级菜单的可视文字（如「更多操作」）；给了就显示「… 文字」，不再是孤立无标签的「…」。 */
  text?: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [popEl, setPopEl] = useState<HTMLDivElement | null>(null);
  const pos = usePopoverPosition(open, trigger.current, popEl, "end", false);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    popEl?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!popEl?.contains(t) && !trigger.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, popEl]);

  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        class={triggerClass ?? (customTrigger ? "ui-menu-trigger" : text ? "ghost sm ui-menu-text-trigger" : "ui-icon-btn ghost sm")}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open ? "true" : "false"}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        {customTrigger ?? (
          <>
            <IconMore size={16} />
            {text ? <span>{text}</span> : null}
          </>
        )}
      </button>
      {open
        ? createPortal(
            <div
              ref={setPopEl}
              id={menuId}
              class="ui-popover ui-menu"
              data-open=""
              role="menu"
              aria-label={label}
              style={pos ? { top: `${pos.top}px`, left: `${pos.left}px` } : { visibility: "hidden" }}
              onKeyDown={(e) => {
                const els = [...(popEl?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') || [])];
                const i = els.indexOf(document.activeElement as HTMLElement);
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  els[(i + 1) % els.length]?.focus();
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  els[(i - 1 + els.length) % els.length]?.focus();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  close();
                } else if (e.key === "Tab") {
                  close(false);
                }
              }}
            >
              {items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="menuitem"
                  class={item.danger ? "ui-menu-item danger" : "ui-menu-item"}
                  disabled={item.disabled}
                  onClick={() => {
                    close();
                    item.onSelect();
                  }}
                >
                  <span class="ui-menu-icon">{item.icon}</span>
                  <span>{item.label}</span>
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

export interface ComboOption {
  value: string;
  label?: string;
  group: string;
  hint?: ComponentChildren;
  hintTone?: "warn" | "error" | "ok";
}

/** 可搜索组合框：选项按 group 分组，允许输入列表外的值。 */
export function Combobox({
  value,
  onChange,
  options,
  placeholder,
  emptyText,
  allowCustom = true,
  invalid,
  id,
  describedBy,
  lang,
}: {
  value: string;
  onChange: (v: string) => void;
  options: ComboOption[];
  placeholder?: string;
  emptyText: string;
  allowCustom?: boolean;
  invalid?: boolean;
  id?: string;
  describedBy?: string;
  lang?: string;
}) {
  const en = lang === "en";
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(allowCustom ? -1 : 0);
  const wrap = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [popEl, setPopEl] = useState<HTMLDivElement | null>(null);
  const pos = usePopoverPosition(open, wrap.current, popEl, "start", true);
  const listId = useId();

  const text = query ?? value;
  const filtered = useMemo(() => {
    const q = (query ?? "").trim().toLowerCase();
    return q
      ? options.filter((o) => o.value.toLowerCase().includes(q) || (o.label || "").toLowerCase().includes(q))
      : options;
  }, [options, query]);
  const groups = useMemo(() => {
    const out: { group: string; items: ComboOption[] }[] = [];
    for (const o of filtered) {
      let g = out.find((x) => x.group === o.group);
      if (!g) out.push((g = { group: o.group, items: [] }));
      g.items.push(o);
    }
    return out;
  }, [filtered]);
  const flat = groups.flatMap((g) => g.items);
  const safeActive =
    flat.length === 0 ? -1 : active >= flat.length ? flat.length - 1 : active < (allowCustom ? -1 : 0) ? (allowCustom ? -1 : 0) : active;

  const commit = (picked?: string) => {
    const next = picked ?? (allowCustom && query !== null ? query.trim() : value);
    if (next !== value) onChange(next);
    setQuery(null);
    setOpen(false);
  };
  const commitRef = useRef(commit);
  commitRef.current = commit;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!popEl?.contains(t) && !wrap.current?.contains(t)) commitRef.current();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, popEl]);

  useEffect(() => {
    if (active !== safeActive) setActive(safeActive);
  }, [active, safeActive]);

  useEffect(() => {
    if (safeActive >= 0) popEl?.querySelector(`[data-index="${safeActive}"]`)?.scrollIntoView({ block: "nearest" });
  }, [safeActive, popEl]);

  return (
    <div ref={wrap} class="ui-combobox" data-open={open ? "" : undefined}>
      <input
        ref={input}
        id={id}
        role="combobox"
        aria-expanded={open ? "true" : "false"}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && safeActive >= 0 && flat[safeActive] ? `${listId}-${safeActive}` : undefined}
        aria-invalid={invalid ? "true" : undefined}
        aria-describedby={describedBy}
        autocomplete="off"
        spellcheck={false}
        placeholder={placeholder}
        value={text}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onInput={(e) => {
          setQuery(e.currentTarget.value);
          setActive(allowCustom ? -1 : 0);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setActive((a) => (flat.length ? Math.min(a + 1, flat.length - 1) : -1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, allowCustom ? -1 : 0));
          } else if (e.key === "Enter") {
            if (!open) return;
            e.preventDefault();
            if (safeActive >= 0 && flat[safeActive]) commit(flat[safeActive].value);
            else if (allowCustom && query !== null) commit(undefined);
            else if (flat[0]) commit(flat[0].value);
            else commit(undefined);
          } else if (e.key === "Escape" && open) {
            e.preventDefault();
            e.stopPropagation();
            setQuery(null);
            setOpen(false);
          } else if (e.key === "Tab") {
            commit();
          }
        }}
      />
      <button
        type="button"
        class="ui-combobox-toggle"
        tabIndex={-1}
        aria-label={en ? "Open list" : "展开列表"}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setOpen((v) => !v);
          input.current?.focus();
        }}
      >
        <IconChevronDown size={14} />
      </button>
      {open
        ? createPortal(
            <div
              ref={setPopEl}
              class="ui-popover ui-listbox"
              data-open=""
              style={
                pos
                  ? { top: `${pos.top}px`, left: `${pos.left}px`, width: `${pos.width}px`, maxHeight: `${pos.maxHeight}px` }
                  : { visibility: "hidden" }
              }
            >
              <div id={listId} role="listbox">
                {groups.map((g) => (
                  <div key={g.group} role="group" aria-label={g.group}>
                    <div class="ui-listbox-group">{g.group}</div>
                    {g.items.map((o) => {
                      const index = flat.indexOf(o);
                      return (
                        <div
                          key={o.value}
                          id={`${listId}-${index}`}
                          data-index={index}
                          role="option"
                          aria-selected={o.value === value ? "true" : "false"}
                          class={index === safeActive ? "ui-option active" : "ui-option"}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setActive(index)}
                          onClick={() => commit(o.value)}
                        >
                          <span class="ui-option-check">{o.value === value ? <IconCheck size={13} /> : null}</span>
                          <span class="ui-option-label">
                            <span class="ui-option-value" title={o.label ? `${o.label} (${o.value})` : o.value}>
                              {o.label || o.value}
                            </span>
                            {o.label && o.label !== o.value ? (
                              <span class="ui-option-sub" title={o.value}>
                                {o.value}
                              </span>
                            ) : null}
                          </span>
                          {o.hint ? (
                            <span class="ui-option-hint" data-tone={o.hintTone}>
                              {o.hint}
                            </span>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ))}
                {!flat.length ? (
                  <div class="ui-listbox-empty">
                    {allowCustom && query?.trim()
                      ? en
                        ? `Press Enter to use "${query.trim()}"`
                        : `回车使用「${query.trim()}」`
                      : emptyText}
                  </div>
                ) : null}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
