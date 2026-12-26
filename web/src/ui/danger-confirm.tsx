import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Button, Dialog, TextInput } from "@shared/design-system";
import { normalizeUiLang } from "@shared/design-system/errors";
import { dangerConfirmReady, type DangerLevel } from "./danger-rules";

export type { DangerLevel } from "./danger-rules";

export function DangerConfirm({
  open,
  level,
  title,
  confirmLabel,
  target,
  count,
  footprint,
  detail,
  sections,
  recoverable,
  confirmName,
  busy = false,
  onConfirm,
  onCancel,
  lang,
}: {
  open: boolean;
  level: DangerLevel;
  title: string;
  confirmLabel: string;
  target?: string;
  count?: number;
  footprint?: string;
  /** 给了就替换默认正文（对象、数量、占用、能否恢复），用于写清量词与保留范围。 */
  detail?: string;
  /** 分组清单（如「将被重置 / 会保留」），每组一个小标题加条目，长清单不再挤成一段。 */
  sections?: readonly { title: string; items: readonly string[] }[];
  recoverable: boolean;
  confirmName?: string;
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
  lang?: string | null;
}): JSX.Element | null {
  const [typed, setTyped] = useState("");
  const en = normalizeUiLang(lang) === "en";

  useEffect(() => {
    if (!open) setTyped("");
  }, [open, level, confirmName]);

  if (!open) return null;

  const ready = dangerConfirmReady(level, confirmName, typed);
  const recoverText = recoverable
    ? en
      ? "This can be restored."
      : "可恢复。"
    : en
      ? "This cannot be undone."
      : "删除后无法恢复。";

  let subjectText = "";
  if (level === "single") {
    if (target) {
      subjectText = en ? `This will delete "${target}".` : `将删除「${target}」。`;
    } else {
      subjectText = en ? "This will delete this item." : "将删除此项。";
    }
  } else if (level === "bulk") {
    if (count !== undefined) {
      subjectText = en ? `This will delete ${count} items.` : `将删除 ${count} 项。`;
    } else {
      subjectText = en ? "This will delete the selected items." : "将删除所选项。";
    }
  } else if (confirmName) {
    subjectText = en
      ? `This will delete all data for "${confirmName}".`
      : `将删除「${confirmName}」的全部数据。`;
  } else {
    subjectText = en
      ? "This will delete all data in this scope."
      : "将删除此范围内的全部数据。";
  }

  const footprintText = footprint
    ? en
      ? `Space used: ${footprint}.`
      : `占用空间：${footprint}。`
    : "";

  const mismatchHint =
    level === "global" && !ready
      ? confirmName
        ? en
          ? `Type "${confirmName}" to confirm`
          : `请输入「${confirmName}」确认`
        : en
          ? "Confirmation name is required."
          : "缺少确认名称，暂无法执行。"
      : undefined;

  return (
    <Dialog
      open={open}
      title={title}
      lang={lang}
      onClose={busy ? undefined : onCancel}
    >
      {(requestCancel) => (
        <div class="ui-danger-confirm">
          <p class="ui-danger-confirm-text">
            {detail ?? `${subjectText}${footprintText ? ` ${footprintText}` : ""} ${recoverText}`}
          </p>

          {sections && sections.length > 0 ? (
            <div class="ui-danger-confirm-sections">
              {sections.map((s) => (
                <section key={s.title} class="ui-danger-confirm-section">
                  <h3 class="ui-danger-confirm-section-title">{s.title}</h3>
                  <ul class="ui-danger-confirm-list">
                    {s.items.map((it) => (
                      <li key={it}>{it}</li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          ) : null}

          {level === "global" ? (
            <div class="ui-danger-confirm-input">
              <TextInput
                value={typed}
                placeholder={confirmName ?? ""}
                aria-label={
                  confirmName
                    ? en
                      ? `Type "${confirmName}" to confirm`
                      : `请输入「${confirmName}」确认`
                    : en
                      ? "Confirmation name"
                      : "确认名称"
                }
                disabled={busy || !confirmName}
                hint={mismatchHint}
                onValueInput={(value) => setTyped(value)}
              />
            </div>
          ) : null}

          <div class="ui-danger-confirm-actions">
            <Button
              variant="secondary"
              disabled={busy}
              onClick={requestCancel}
            >
              {en ? "Cancel" : "取消"}
            </Button>
            <Button
              variant="danger"
              busy={busy}
              disabled={!ready || busy}
              onClick={() => {
                if (!ready || busy) return;
                void onConfirm();
              }}
            >
              {confirmLabel}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
