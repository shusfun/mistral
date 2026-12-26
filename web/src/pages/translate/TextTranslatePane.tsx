import { useRef } from "preact/hooks";
import {
  Button,
  CopyButton,
  IconClose,
  IconTranslate,
  SegmentedControl,
  Textarea,
} from "@shared/design-system";
import type {
  TranslateInputStats,
  TranslationHistoryEntry,
} from "../../translate-input";
import type { StreamSegmentItem } from "../../translate-stream";
import type { ChannelView } from "../../llm-types";
import type { TranslationStoreStatus } from "../../types";
import { Tag } from "../../ui/primitives";
import { StatusText } from "../../ui/status-text";
import {
  formatLimitErrorText,
  formatLimitSummaryText,
  formatOcrDuration,
  formatSegmentSourceLabel,
  formatStageHint,
  type ResultDisplayMode,
  type StageProgress,
} from "./helpers";
import { HistoryPopover } from "./HistoryPopover";
import { SegmentErrorRow } from "./SegmentErrorRow";

export function TextTranslatePane({
  hidden,
  uiLang,
  en,
  sourceText,
  fontSizeMode,
  inputStats,
  translationStore,
  channels,
  displayMode,
  segments,
  fullTranslatedText,
  translating,
  isStale,
  stageProgress,
  stageElapsedMs,
  ocrMs,
  retryingSet,
  retryDeadlines,
  nowMs,
  history,
  hasFault,
  onDisplayModeChange,
  onSourceInput,
  onSubmit,
  onCancel,
  onRetrySegment,
  onRestoreHistory,
  onClearHistory,
}: {
  hidden: boolean;
  uiLang: "zh-CN" | "en";
  en: boolean;
  sourceText: string;
  fontSizeMode: "short" | "normal";
  inputStats: TranslateInputStats;
  translationStore?: TranslationStoreStatus;
  channels?: ReadonlyArray<Pick<ChannelView, "id" | "label">>;
  displayMode: ResultDisplayMode;
  segments: StreamSegmentItem[];
  fullTranslatedText: string;
  translating: boolean;
  isStale: boolean;
  stageProgress: StageProgress | null;
  stageElapsedMs: number;
  ocrMs?: number;
  retryingSet: Set<number>;
  retryDeadlines: Record<number, number>;
  nowMs: number;
  history: TranslationHistoryEntry[];
  hasFault: boolean;
  onDisplayModeChange: (next: ResultDisplayMode) => void;
  onSourceInput: (value: string) => void;
  onSubmit: (overrideText?: string) => void;
  onCancel: () => void;
  onRetrySegment: (seg: StreamSegmentItem) => void;
  onRestoreHistory: (entry: TranslationHistoryEntry) => void;
  onClearHistory: () => void;
}) {
  const composing = useRef(false);
  const limitSummary = formatLimitSummaryText(inputStats, translationStore, uiLang);
  const limitError = formatLimitErrorText(inputStats, uiLang);
  const showStatusSlot = Boolean(stageProgress || isStale);

  const viewOpts: { value: ResultDisplayMode; label: string }[] = [
    { value: "bilingual", label: en ? "Bilingual" : "段落对照" },
    { value: "translation", label: en ? "Translation" : "只看译文" },
  ];

  return (
    <div class="mg-mode-pane" hidden={hidden}>
      <div class="mg-studio-card">
        <div class="mg-studio-pane mg-studio-source">
          <Textarea
            class="mg-studio-textarea"
            data-size={fontSizeMode}
            placeholder={
              en
                ? "Type or paste text to translate"
                : "输入或粘贴需要翻译的文字"
            }
            value={sourceText}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={(event) => {
              composing.current = false;
              onSourceInput(event.currentTarget.value);
            }}
            onValueInput={(value) => {
              onSourceInput(value);
            }}
            onKeyDown={(event) => {
              if (
                !composing.current &&
                !event.isComposing &&
                (event.ctrlKey || event.metaKey) &&
                event.key === "Enter"
              ) {
                event.preventDefault();
                onSubmit(event.currentTarget.value);
              }
            }}
          />
          {inputStats.exceeded.any ? (
            <div class="mg-limit-error" role="alert">
              <StatusText state="fault" dot={false} label={limitError} />
            </div>
          ) : null}
          <div class="mg-studio-foot">
            <div class="mg-studio-foot-meta">
              {inputStats.exceeded.any ? (
                <StatusText state="fault" dot={false} label={limitSummary} />
              ) : inputStats.nearLimit.any ? (
                <StatusText state="attention" dot={false} label={limitSummary} />
              ) : (
                <span class="mg-char-counter">{limitSummary}</span>
              )}
              <HistoryPopover
                history={history}
                en={en}
                onRestore={onRestoreHistory}
                onClear={onClearHistory}
              />
            </div>
            <div class="mg-studio-foot-actions">
              {sourceText ? (
                <Button size="sm" variant="ghost" onClick={() => onSourceInput("")}>
                  {en ? "Clear" : "清空"}
                </Button>
              ) : null}
              {translating ? (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<IconClose size={14} />}
                  onClick={onCancel}
                >
                  {en ? "Cancel" : "取消"}
                </Button>
              ) : null}
              <span class="mg-shortcut-hint">Ctrl + Enter</span>
              <Button
                variant={hasFault ? "secondary" : "primary"}
                disabled={!inputStats.canSubmit}
                busy={translating}
                onClick={() => onSubmit()}
              >
                {en ? "Translate" : "翻译"}
              </Button>
            </div>
          </div>
        </div>

        <div
          class="mg-studio-pane mg-studio-result"
          data-stale={isStale ? "true" : undefined}
          aria-busy={translating}
        >
          <div class="mg-studio-head">
            <SegmentedControl
              value={displayMode}
              onChange={onDisplayModeChange}
              options={viewOpts}
              ariaLabel={en ? "Display mode" : "展示模式"}
            />
            <div class="mg-studio-head-right">
              {ocrMs ? <span class="hint">{formatOcrDuration(ocrMs, uiLang)}</span> : null}
              <CopyButton
                text={fullTranslatedText}
                label={
                  isStale
                    ? en
                      ? "Copy old"
                      : "复制旧译文"
                    : en
                      ? "Copy"
                      : "复制译文"
                }
                size="sm"
                lang={uiLang}
              />
            </div>
          </div>

          {showStatusSlot ? (
            <div class="mg-result-status-slot" aria-live="polite">
              {stageProgress ? (
                <span class="hint mg-stage-hint">
                  {formatStageHint(stageElapsedMs, uiLang)}
                </span>
              ) : isStale ? (
                <StatusText
                  state="attention"
                  dot={false}
                  label={en ? "Source changed — click Translate" : "原文已改，点翻译更新"}
                />
              ) : null}
            </div>
          ) : null}

          {segments.length > 0 ? (
            <div
              class="mg-float-body"
              data-mode={displayMode}
              data-size={fontSizeMode}
            >
              {segments.map((seg) => {
                const isRetrying = retryingSet.has(seg.index);
                const isBusy = seg.status === "loading" || isRetrying;
                const isVerbatim =
                  seg.source_kind === "verbatim" || seg.channel === "verbatim";
                return (
                  <div
                    key={seg.index}
                    class="mg-para-item"
                    data-verbatim={isVerbatim ? "true" : undefined}
                  >
                    {displayMode === "bilingual" && !isVerbatim ? (
                      <p class="mg-para-raw">{seg.raw_source || seg.source}</p>
                    ) : null}
                    {seg.translation ? (
                      <div class="mg-para-trans-row">
                        {isVerbatim ? (
                          <pre class="mg-para-code"><code>{seg.translation}</code></pre>
                        ) : (
                          <p class="mg-para-trans">{seg.translation}</p>
                        )}
                        <span class="mg-para-tag-wrap">
                          <Tag
                            tone={
                              seg.source_kind === "user" ||
                              seg.source_kind?.startsWith("pack:") ||
                              seg.channel === "revision" ||
                              seg.channel === "dictionary"
                                ? "accent"
                                : undefined
                            }
                          >
                            {formatSegmentSourceLabel(seg, uiLang, channels)}
                          </Tag>
                        </span>
                      </div>
                    ) : isBusy ? (
                      <div class="mg-para-loading" aria-live="polite">
                        <span class="mg-para-dot" aria-hidden="true" />
                        <span>{en ? "Translating…" : "翻译中…"}</span>
                      </div>
                    ) : seg.error ? (
                      <SegmentErrorRow
                        seg={seg}
                        uiLang={uiLang}
                        en={en}
                        isRetrying={isRetrying}
                        isStale={isStale}
                        retryDeadline={retryDeadlines[seg.index]}
                        nowMs={nowMs}
                        onRetry={onRetrySegment}
                      />
                    ) : (
                      <span class="hint">{en ? "Cancelled" : "未完成"}</span>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div class="mg-studio-empty">
              <IconTranslate size={24} />
              <span>
                {translating
                  ? stageProgress
                    ? formatStageHint(stageElapsedMs, uiLang)
                    : en
                      ? "Translating…"
                      : "正在翻译…"
                  : en
                    ? "Translation will appear here"
                    : "译文将在此按段落显示"}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
