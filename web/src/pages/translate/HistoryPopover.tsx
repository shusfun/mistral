import { createPortal } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";
import { Button } from "@shared/design-system";
import type { TranslationHistoryEntry } from "../../translate-input";
import { IconClock } from "../../ui/icons";
import { usePopoverPosition } from "../../ui/overlays";

export function HistoryPopover({
  history,
  en,
  onRestore,
  onClear,
}: {
  history: TranslationHistoryEntry[];
  en: boolean;
  onRestore: (entry: TranslationHistoryEntry) => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const [popEl, setPopEl] = useState<HTMLDivElement | null>(null);
  const pos = usePopoverPosition(open, triggerRef.current, popEl, "start", false);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (!triggerRef.current?.contains(target) && !popEl?.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, popEl]);

  if (history.length === 0) return null;

  return (
    <span ref={triggerRef} class="mg-history-wrap">
      <Button
        size="sm"
        variant="ghost"
        class="mg-history-trigger"
        icon={<IconClock size={14} />}
        aria-expanded={open ? "true" : "false"}
        aria-haspopup="menu"
        onClick={() => setOpen((v) => !v)}
      >
        {en ? "Recent" : "最近"}
      </Button>
      {open
        ? createPortal(
            <div
              ref={setPopEl}
              class="ui-popover mg-history-popover"
              data-open=""
              role="menu"
              style={
                pos
                  ? {
                      top: `${pos.top}px`,
                      left: `${pos.left}px`,
                      maxHeight: `${pos.maxHeight}px`,
                    }
                  : { visibility: "hidden" }
              }
            >
              <div class="mg-history-head">
                <span>{en ? "Recent (in memory)" : "最近翻译（仅内存）"}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  class="mg-history-clear"
                  onClick={() => {
                    onClear();
                    setOpen(false);
                  }}
                >
                  {en ? "Clear" : "清空"}
                </Button>
              </div>
              <div class="mg-history-list">
                {history.map((entry) => (
                  <Button
                    key={entry.id}
                    size="sm"
                    variant="ghost"
                    role="menuitem"
                    class="mg-history-item"
                    onClick={() => {
                      setOpen(false);
                      onRestore(entry);
                    }}
                  >
                    <span class="mg-history-src" title={entry.source}>
                      {entry.source}
                    </span>
                    <span class="mg-history-trans" title={entry.translation}>
                      {entry.translation}
                    </span>
                  </Button>
                ))}
              </div>
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}
