import type { RefObject } from "preact";
import {
  Badge,
  Button,
  IconCopy,
  IconSettings,
  IconSquare,
  IconTranslate,
  IconUpload,
  SegmentedControl,
  Select,
} from "@shared/design-system";
import { StatusDot } from "../ui/status";
import type { PdfViewMode } from "./types";

export function PdfToolbar({
  en,
  docTitle,
  pageCount,
  progress,
  fileInputRef,
  loadingPdf,
  translating,
  targetLang,
  targetLangOptions,
  viewMode,
  translatedCount,
  untranslatedCount,
  translatableCount,
  langChanged,
  onFilePick,
  onTargetLangChange,
  onViewModeChange,
  onCopyAll,
  onTranslateAll,
  onStop,
  onOpenSettings,
}: {
  en: boolean;
  docTitle: string;
  pageCount: number;
  progress: { done: number; total: number } | null;
  fileInputRef: RefObject<HTMLInputElement | null>;
  loadingPdf: boolean;
  translating: boolean;
  targetLang: string;
  targetLangOptions: { value: string; label: string }[];
  viewMode: PdfViewMode;
  translatedCount: number;
  untranslatedCount: number;
  translatableCount: number;
  langChanged: boolean;
  onFilePick: (e: Event) => void;
  onTargetLangChange: (value: string) => void;
  onViewModeChange: (value: PdfViewMode) => void;
  onCopyAll: () => void;
  onTranslateAll: () => void;
  onStop: () => void;
  onOpenSettings: () => void;
}) {
  return (
    <header class="pdf-topbar">
      <div class="pdf-topbar-left">
        <span class="pdf-brand">
          <img src="./icons/logo.svg" alt="" />
          <span>{en ? "Qingyi PDF" : "轻译 · PDF 阅读"}</span>
        </span>
        {docTitle ? (
          <>
            <span class="muted">·</span>
            <strong style={{ fontSize: "var(--font-sm)" }}>{docTitle}</strong>
            <Badge tone="neutral">
              {en ? `${pageCount}p` : `${pageCount} 页`}
            </Badge>
          </>
        ) : null}
        {progress ? (
          <StatusDot tone="pending">
            {en
              ? `Translating ${progress.done} / ${progress.total}`
              : `正在翻译 ${progress.done} / ${progress.total}`}
          </StatusDot>
        ) : null}
      </div>

      <div class="pdf-topbar-right">
        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,application/pdf"
          style={{ display: "none" }}
          onChange={onFilePick}
        />
        {pageCount > 0 ? (
          <>
            <div class="pdf-topbar-select">
              <Select
                aria-label={en ? "Target language" : "目标语言"}
                value={targetLang}
                disabled={translating}
                options={targetLangOptions}
                onValueChange={onTargetLangChange}
              />
            </div>
            <SegmentedControl
              value={viewMode}
              onChange={onViewModeChange}
              options={[
                { value: "bilingual", label: en ? "Bilingual" : "双语对照" },
                { value: "chinese", label: en ? "Translated" : "仅看译文" },
                { value: "original", label: en ? "Original" : "仅看原文" },
              ]}
            />
          </>
        ) : null}
        <Button
          size="sm"
          icon={<IconUpload size={14} />}
          busy={loadingPdf}
          disabled={translating}
          onClick={() => fileInputRef.current?.click()}
        >
          {en ? "Open PDF" : "打开 PDF"}
        </Button>
        {pageCount > 0 ? (
          <>
            <Button
              size="sm"
              icon={<IconCopy size={14} />}
              disabled={translating || translatedCount === 0}
              onClick={onCopyAll}
            >
              {en ? "Copy all" : "复制全部译文"}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<IconTranslate size={14} />}
              busy={translating}
              disabled={!langChanged && untranslatedCount === 0}
              onClick={onTranslateAll}
            >
              {langChanged
                ? en
                  ? `Retranslate (${translatableCount})`
                  : `重新翻译（${translatableCount}）`
                : en
                  ? `Translate (${untranslatedCount})`
                  : `翻译全文（${untranslatedCount}）`}
            </Button>
            {translating ? (
              <Button
                variant="danger"
                size="sm"
                icon={<IconSquare size={13} />}
                onClick={onStop}
              >
                {en ? "Stop" : "停止"}
              </Button>
            ) : null}
          </>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          icon={<IconSettings size={14} />}
          onClick={onOpenSettings}
        >
          {en ? "Settings" : "设置"}
        </Button>
      </div>
      {progress ? (
        <div
          class="pdf-progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.done}
        >
          <span
            style={{
              transform: `scaleX(${progress.total ? progress.done / progress.total : 0})`,
            }}
          />
        </div>
      ) : null}
    </header>
  );
}
