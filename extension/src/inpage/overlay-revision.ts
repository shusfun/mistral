import {
  extractTokenSlices,
  orderedPlaceholders,
  validTranslation,
} from "../types";
import { resolvePageError } from "./errors-lite";
import type { PopoverGuard } from "./overlay-selection";

function renderTextWithPlaceholderChips(
  container: HTMLElement,
  text: string,
  isEn: boolean,
) {
  const tokenRe = /__QY(\d+)__/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  let count = 0;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > cursor) {
      container.append(
        document.createTextNode(text.slice(cursor, match.index)),
      );
    }
    count++;
    const chip = document.createElement("span");
    chip.className = "qy-ph-chip";
    chip.setAttribute("contenteditable", "false");
    chip.textContent = isEn ? `Part ${count}` : `片段 ${count}`;
    container.append(chip);
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    container.append(document.createTextNode(text.slice(cursor)));
  }
}

function autoGrowTextarea(area: HTMLTextAreaElement) {
  area.style.height = "auto";
  const h = Math.max(34, Math.min(180, area.scrollHeight || 34));
  area.style.height = `${h}px`;
  area.style.overflowY = (area.scrollHeight || 0) > 180 ? "auto" : "hidden";
}

export interface RevisionEditorParams {
  rect: DOMRect;
  source: string;
  initialTranslation: string;
  onSaved?: (newTranslation: string) => void;
}

export function renderRevisionEditorPopover(
  ctx: {
    popoverEl: HTMLElement;
    lang: string;
    isEn: boolean;
    getLastPopoverRect: () => DOMRect | null;
    getPopoverGuard: () => PopoverGuard | null;
    setPopoverGuard: (g: PopoverGuard) => void;
    closeButton: () => HTMLButtonElement;
    closePopover: () => void;
    requestClosePopover: (
      source: "backdrop" | "close-button" | "cancel" | "escape",
    ) => void;
    positionPopoverNear: (rect: DOMRect) => void;
    onSaveRevision: (payload: {
      source: string;
      translation: string;
    }) => Promise<void>;
  },
  params: RevisionEditorParams,
) {
  const { popoverEl, lang, isEn } = ctx;
  popoverEl.classList.remove("narrow");
  popoverEl.classList.add("qy-rev-popover");
  popoverEl.replaceChildren();

  const head = document.createElement("div");
  head.className = "popover-head qy-rev-head";
  const title = document.createElement("div");
  title.className = "popover-title strong";
  title.textContent = isEn
    ? "Edit & Save Revision"
    : "修正译文并存为用户修订";
  head.append(title, ctx.closeButton());

  const revBody = document.createElement("div");
  revBody.className = "qy-rev-body";

  const srcBox = document.createElement("div");
  srcBox.className = "popover-source";
  renderTextWithPlaceholderChips(srcBox, params.source, isEn);

  // Protect internal __QY0__ placeholders with non-editable chips and per-segment inputs (E-02).
  const tokens = orderedPlaceholders(params.source).filter((t) =>
    /^__QY\d+__$/.test(t),
  );
  let readCurrentValue: () => string;
  let focusFirst: () => void;
  let editorNode: HTMLElement;
  const growAreas: HTMLTextAreaElement[] = [];

  if (tokens.length === 0) {
    const editor = document.createElement("textarea");
    editor.value = params.initialTranslation;
    readCurrentValue = () => editor.value.trim();
    focusFirst = () => editor.focus();
    editorNode = editor;
  } else {
    const segWrap = document.createElement("div");
    segWrap.className = "qy-rev-segments";
    const parsed = extractTokenSlices(tokens, params.initialTranslation);
    const initialEntries =
      parsed ??
      tokens.map((token, i) => ({
        token,
        text:
          i === 0
            ? params.initialTranslation.replace(/__QY\d+__/g, "")
            : "",
      }));
    const slots: { token: string; area: HTMLTextAreaElement }[] = [];

    initialEntries.forEach((entry, i) => {
      const tokMatch = /^__QY(\d+)__$/.exec(entry.token);
      const displayIdx = tokMatch ? Number(tokMatch[1]) + 1 : i + 1;

      const sep = document.createElement("div");
      sep.className = "qy-rev-sep";
      const chip = document.createElement("span");
      chip.className = "qy-ph-chip";
      chip.setAttribute("contenteditable", "false");
      chip.textContent = isEn ? `Part ${displayIdx}` : `片段 ${displayIdx}`;
      sep.append(chip);
      segWrap.append(sep);

      const area = document.createElement("textarea");
      area.rows = 1;
      area.value = entry.text;
      area.addEventListener("input", () => autoGrowTextarea(area));
      growAreas.push(area);
      slots.push({ token: entry.token, area });
      segWrap.append(area);
    });

    readCurrentValue = () =>
      slots
        .map(({ token, area }) => `${token}${area.value}`)
        .join("")
        .trim();
    focusFirst = () => slots[0]?.area.focus();
    editorNode = segWrap;
  }

  revBody.append(srcBox, editorNode);

  const initialTrimmed = params.initialTranslation.trim();
  const confirmBar = document.createElement("div");
  confirmBar.className = "qy-rev-confirm";
  confirmBar.hidden = true;
  const confirmText = document.createElement("span");
  confirmText.textContent = isEn
    ? "Discard unsaved revision?"
    : "放弃未保存的修订？";
  const confirmActions = document.createElement("div");
  confirmActions.className = "qy-rev-confirm-actions";
  const keepEditingBtn = document.createElement("button");
  keepEditingBtn.type = "button";
  keepEditingBtn.className = "btn";
  keepEditingBtn.textContent = isEn ? "Keep editing" : "继续编辑";
  keepEditingBtn.onclick = () => {
    confirmBar.hidden = true;
    const guard = ctx.getPopoverGuard();
    if (guard) guard.confirmOpen = false;
    ctx.positionPopoverNear(ctx.getLastPopoverRect() || params.rect);
    focusFirst();
  };
  const discardBtn = document.createElement("button");
  discardBtn.type = "button";
  discardBtn.className = "btn";
  discardBtn.textContent = isEn ? "Discard" : "放弃并关闭";
  discardBtn.onclick = ctx.closePopover;
  confirmActions.append(keepEditingBtn, discardBtn);
  confirmBar.append(confirmText, confirmActions);

  ctx.setPopoverGuard({
    mode: "revision",
    isDirty: () => readCurrentValue() !== initialTrimmed,
    confirmOpen: false,
    showConfirm: () => {
      const guard = ctx.getPopoverGuard();
      if (guard) guard.confirmOpen = true;
      confirmBar.hidden = false;
      ctx.positionPopoverNear(ctx.getLastPopoverRect() || params.rect);
      keepEditingBtn.focus();
    },
  });

  const statusMsg = document.createElement("div");
  statusMsg.className = "popover-status";
  statusMsg.hidden = true;

  const actions = document.createElement("div");
  actions.className = "popover-actions";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn";
  cancelBtn.textContent = isEn ? "Cancel" : "取消";
  cancelBtn.onclick = () => ctx.requestClosePopover("cancel");

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn primary";
  saveBtn.textContent = isEn ? "Save revision" : "保存修订";
  saveBtn.onclick = async () => {
    const nextVal = readCurrentValue();
    if (!validTranslation(params.source, nextVal)) {
      statusMsg.hidden = false;
      statusMsg.setAttribute("role", "alert");
      statusMsg.textContent = resolvePageError(
        "invalid_translation",
        lang,
      ).message;
      ctx.positionPopoverNear(ctx.getLastPopoverRect() || params.rect);
      return;
    }
    saveBtn.disabled = true;
    try {
      await ctx.onSaveRevision({
        source: params.source,
        translation: nextVal,
      });
      params.onSaved?.(nextVal);
      ctx.closePopover();
    } catch (err) {
      saveBtn.disabled = false;
      statusMsg.hidden = false;
      statusMsg.setAttribute("role", "alert");
      statusMsg.textContent = resolvePageError(err, lang).message;
      ctx.positionPopoverNear(ctx.getLastPopoverRect() || params.rect);
    }
  };

  const revFoot = document.createElement("div");
  revFoot.className = "qy-rev-foot";
  actions.append(cancelBtn, saveBtn);
  revFoot.append(confirmBar, statusMsg, actions);
  popoverEl.append(head, revBody, revFoot);
  ctx.positionPopoverNear(params.rect);
  if (growAreas.length > 0) {
    growAreas.forEach(autoGrowTextarea);
    ctx.positionPopoverNear(params.rect);
  }
  focusFirst();
}
