import type { OriginText } from "./origin";
import { ICON_CLOSE, ICON_RETRY } from "./overlay-theme";

export interface PopoverGuard {
  mode: "selection" | "revision" | "error";
  isDirty: () => boolean;
  showConfirm: () => void;
  confirmOpen: boolean;
}

export function createCloseButton(
  isEn: boolean,
  onClose: () => void,
): HTMLButtonElement {
  const close = document.createElement("button");
  close.type = "button";
  close.className = "close icon-btn";
  close.innerHTML = ICON_CLOSE;
  close.setAttribute("aria-label", isEn ? "Close" : "关闭");
  close.title = isEn ? "Close" : "关闭";
  close.onclick = onClose;
  return close;
}

export function createOriginLine(origin: OriginText): HTMLDivElement {
  const line = document.createElement("div");
  line.className = "origin";
  line.dataset.tone = origin.tone;
  const dot = document.createElement("span");
  dot.className = "origin-dot";
  const title = document.createElement("span");
  title.className = "origin-title";
  title.textContent = origin.title;
  line.append(dot, title);
  if (origin.detail) {
    const detail = document.createElement("span");
    detail.className = "origin-detail";
    detail.textContent = origin.detail;
    detail.title = origin.detail;
    line.append(detail);
  }
  return line;
}

export interface SelectionPopoverParams {
  rect: DOMRect;
  source: string;
  hasLineBreaks?: boolean;
  preserveLineBreaks?: boolean;
  canSaveRevision?: boolean;
  loading?: boolean;
  translation?: string;
  origin?: OriginText;
  error?: string;
  onTogglePreserveLines?: (next: boolean) => void;
  onRetranslateSource?: (editedSource: string) => void;
}

export function renderSelectionPopover(
  ctx: {
    popoverEl: HTMLElement;
    isEn: boolean;
    closeButton: () => HTMLButtonElement;
    closePopover: () => void;
    setPopoverGuard: (g: PopoverGuard) => void;
    positionPopoverNear: (rect: DOMRect) => void;
    showRevisionEditor: (params: {
      rect: DOMRect;
      source: string;
      initialTranslation: string;
    }) => void;
  },
  params: SelectionPopoverParams,
) {
  const { popoverEl, isEn } = ctx;
  ctx.setPopoverGuard({
    mode: "selection",
    isDirty: () => false,
    showConfirm: ctx.closePopover,
    confirmOpen: false,
  });
  popoverEl.classList.remove("narrow", "qy-rev-popover");
  popoverEl.replaceChildren();

  const head = document.createElement("div");
  head.className = "popover-head";
  const titleWrap = document.createElement("div");
  titleWrap.className = "popover-title";
  const titleText = document.createElement("span");
  titleText.textContent = isEn ? "Selection" : "划词翻译";
  titleWrap.append(titleText);

  if (params.hasLineBreaks && params.onTogglePreserveLines) {
    const modeBtn = document.createElement("button");
    modeBtn.type = "button";
    modeBtn.className = "mode-toggle";
    const lineByLine = !!params.preserveLineBreaks;
    modeBtn.textContent = lineByLine
      ? isEn
        ? "Line-by-line"
        : "按原换行"
      : isEn
        ? "Smart merge"
        : "合并段落";
    modeBtn.title = lineByLine
      ? isEn
        ? "Click to reconstruct paragraphs"
        : "点击切换为智能合并段落"
      : isEn
        ? "Click to translate line-by-line"
        : "点击切换为按原换行逐行翻译";
    modeBtn.onclick = () => params.onTogglePreserveLines!(!lineByLine);
    titleWrap.append(modeBtn);
  }

  head.append(titleWrap, ctx.closeButton());
  popoverEl.append(head);

  const body = document.createElement("div");
  body.className = params.error ? "popover-body error" : "popover-body";
  if (params.loading) {
    body.className = "popover-body loading";
    body.setAttribute(
      "aria-label",
      isEn ? "Translating…" : "正在翻译选中内容…",
    );
    for (const w of [92, 78, 54]) {
      const line = document.createElement("span");
      line.className = "skeleton-line";
      line.style.width = `${w}%`;
      body.append(line);
    }
  } else if (params.error) {
    body.setAttribute("role", "alert");
    body.textContent = params.error;
  } else {
    body.textContent = params.translation || "";
  }
  popoverEl.append(body);

  if (params.origin && !params.loading && !params.error) {
    popoverEl.append(createOriginLine(params.origin));
  }

  if (!params.loading) {
    const actions = document.createElement("div");
    actions.className = "popover-actions";
    const statusMsg = document.createElement("div");
    statusMsg.className = "popover-status";
    statusMsg.hidden = true;

    if (params.translation && !params.error) {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "btn primary";
      copyBtn.textContent = isEn ? "Copy" : "复制译文";
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(params.translation!);
          statusMsg.textContent = isEn ? "Copied." : "已复制译文。";
          statusMsg.hidden = false;
        } catch {
          statusMsg.textContent = isEn ? "Copy failed." : "复制失败。";
          statusMsg.hidden = false;
        }
      };
      actions.append(copyBtn);
    }

    let editorWrap: HTMLDivElement | null = null;
    if (params.onRetranslateSource) {
      const editSrcBtn = document.createElement("button");
      editSrcBtn.type = "button";
      editSrcBtn.className = "btn";
      editSrcBtn.textContent = isEn ? "Source" : "原文";
      editorWrap = document.createElement("div");
      editorWrap.className = "popover-editor-wrap";
      editorWrap.hidden = true;

      const srcArea = document.createElement("textarea");
      srcArea.rows = 3;
      srcArea.value = params.source;

      const reBtn = document.createElement("button");
      reBtn.type = "button";
      reBtn.className = "btn primary";
      reBtn.textContent = isEn ? "Re-translate" : "重新翻译";
      reBtn.onclick = () => {
        const val = srcArea.value.trim();
        if (val) params.onRetranslateSource!(val);
      };
      editorWrap.append(srcArea, reBtn);

      editSrcBtn.onclick = () => {
        editorWrap!.hidden = !editorWrap!.hidden;
        ctx.positionPopoverNear(params.rect);
        if (!editorWrap!.hidden) srcArea.focus();
      };
      actions.append(editSrcBtn);
    }

    if (
      params.translation &&
      !params.error &&
      params.canSaveRevision !== false
    ) {
      const reviseBtn = document.createElement("button");
      reviseBtn.type = "button";
      reviseBtn.className = "btn";
      reviseBtn.textContent = isEn ? "Save revision" : "存为修订";
      reviseBtn.onclick = () => {
        ctx.showRevisionEditor({
          rect: params.rect,
          source: params.source,
          initialTranslation: params.translation!,
        });
      };
      actions.append(reviseBtn);
    }

    if (actions.childElementCount > 0) {
      popoverEl.append(actions, statusMsg);
    }
    if (editorWrap) {
      popoverEl.append(editorWrap);
    }
  }

  ctx.positionPopoverNear(params.rect);
}

export interface ErrorDetailsParams {
  rect: DOMRect;
  message: string;
  code: string;
  actionLabel?: string;
  onAction?: () => void;
  onRetry: () => void;
}

export function renderErrorDetailsPopover(
  ctx: {
    popoverEl: HTMLElement;
    isEn: boolean;
    hideHoverCard: (force?: boolean) => void;
    closeButton: () => HTMLButtonElement;
    closePopover: () => void;
    setPopoverGuard: (g: PopoverGuard) => void;
    positionPopoverNear: (rect: DOMRect) => void;
  },
  params: ErrorDetailsParams,
) {
  const { popoverEl, isEn } = ctx;
  ctx.hideHoverCard(true);
  ctx.setPopoverGuard({
    mode: "error",
    isDirty: () => false,
    showConfirm: ctx.closePopover,
    confirmOpen: false,
  });
  popoverEl.classList.remove("qy-rev-popover");
  popoverEl.replaceChildren();
  popoverEl.classList.add("narrow");
  const head = document.createElement("div");
  head.className = "popover-head";
  const title = document.createElement("div");
  title.className = "popover-title strong";
  title.textContent = isEn
    ? "This paragraph wasn't translated"
    : "这段没有译出来";
  head.append(title, ctx.closeButton());
  const body = document.createElement("p");
  body.className = "popover-reason";
  body.textContent = params.message;
  const diag = document.createElement("details");
  diag.className = "popover-diag";
  const diagSummary = document.createElement("summary");
  diagSummary.textContent = isEn ? "Diagnostic details" : "诊断信息";
  const diagBody = document.createElement("div");
  diagBody.className = "popover-diag-row";
  const code = document.createElement("code");
  code.className = "popover-code";
  code.textContent = params.code;
  const copyDiag = document.createElement("button");
  copyDiag.type = "button";
  copyDiag.className = "btn popover-diag-copy";
  copyDiag.textContent = isEn ? "Copy" : "复制";
  copyDiag.onclick = async () => {
    const payload = `${params.code}\n${params.message}`;
    try {
      await navigator.clipboard.writeText(payload);
      copyDiag.textContent = isEn ? "Copied" : "已复制";
    } catch {
      copyDiag.textContent = isEn ? "Copy failed" : "复制失败";
    }
    window.setTimeout(() => {
      copyDiag.textContent = isEn ? "Copy" : "复制";
    }, 1600);
  };
  diagBody.append(code, copyDiag);
  diag.append(diagSummary, diagBody);
  const actions = document.createElement("div");
  actions.className = "popover-actions";
  const isReloaded = params.code === "EXTENSION_RELOADED";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "btn primary";
  if (isReloaded) {
    retry.textContent =
      params.actionLabel || (isEn ? "Refresh page" : "刷新页面");
    retry.onclick = () => {
      ctx.closePopover();
      if (params.onAction) params.onAction();
      else window.location.reload();
    };
    actions.append(retry);
  } else {
    retry.innerHTML = `${ICON_RETRY}<span>${isEn ? "Try again" : "重试这段"}</span>`;
    retry.onclick = () => {
      ctx.closePopover();
      params.onRetry();
    };
    actions.append(retry);
    if (params.actionLabel && params.onAction) {
      const fixBtn = document.createElement("button");
      fixBtn.type = "button";
      fixBtn.className = "btn";
      fixBtn.textContent = params.actionLabel;
      fixBtn.onclick = () => {
        ctx.closePopover();
        params.onAction!();
      };
      actions.append(fixBtn);
    }
  }
  popoverEl.append(head, body, diag, actions);
  ctx.positionPopoverNear(params.rect);
  retry.focus();
}
