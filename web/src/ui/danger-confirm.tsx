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
      ? `This will remove all data for "${confirmName}".`
      : `将移除「${confirmName}」的全部数据。`;
  } else {
    subjectText = en
      ? "This will remove all data in this scope."
      : "将移除此范围内的全部数据。";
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
