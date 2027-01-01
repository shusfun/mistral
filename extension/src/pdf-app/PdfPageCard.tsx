import { Badge, Button, IconTranslate, type UiLang } from "@shared/design-system";
import { describeOrigin } from "../inpage/origin";
import { resolvePageError } from "../inpage/errors-lite";
import { StatusDot } from "../ui/status";
import { PdfCanvasPreview } from "./PdfCanvasPreview";
import type { PdfPageData, PdfParagraph, PdfViewMode } from "./types";

export function PdfPageCard({
  page,
  pdfDoc,
  viewMode,
  targetLang,
  lang,
  en,
  translating,
  onTranslateSubset,
}: {
  page: PdfPageData;
  pdfDoc: any;
  viewMode: PdfViewMode;
  targetLang: string;
  lang: UiLang;
  en: boolean;
  translating: boolean;
  onTranslateSubset: (subset: PdfParagraph[]) => void;
}) {
  return (
    <section class="pdf-page">
      <div class="pdf-page-head">
        <span class="pdf-page-no">
          {en ? `Page ${page.pageNumber}` : `第 ${page.pageNumber} 页`}
        </span>
        <span class="pdf-page-rule" aria-hidden="true" />
        <Button
          size="sm"
          variant="ghost"
          icon={<IconTranslate size={13} />}
          disabled={
            translating ||
            page.paragraphs.every(
              (p) => Boolean(p.translation) || Boolean(p.verbatim),
            )
          }
          onClick={() =>
            onTranslateSubset(
              page.paragraphs.filter((p) => !p.translation && !p.verbatim),
            )
          }
        >
          {en ? "Translate page" : "翻译本页"}
        </Button>
      </div>

      <div class="pdf-columns" data-view={viewMode}>
        <div class="pdf-figure">
          {pdfDoc ? (
            <PdfCanvasPreview pdfDoc={pdfDoc} pageNumber={page.pageNumber} />
          ) : null}
        </div>
        <div class="pdf-text">
          {page.paragraphs.length === 0 ? (
            <p class="pdf-note">
              {en
                ? "No selectable text on this page. Scanned pages can be translated as images in Berth's mistral workbench."
                : "这一页没有可选中的文字，扫描页可将页面图片粘贴或拖入 Berth 的 mistral 图片翻译。"}
            </p>
          ) : (
            page.paragraphs.map((para) => {
              if (para.verbatim) {
                return (
                  <div key={para.id} class="pdf-para" data-state="verbatim">
                    <div class="pdf-para-verbatim-head">
                      <Badge tone="neutral">{en ? "Code" : "代码"}</Badge>
                    </div>
                    <pre class="pdf-para-code">
                      <code>{para.source}</code>
                    </pre>
                  </div>
                );
              }
              const originText = describeOrigin(para.origin, lang);
              const state = para.translation
                ? "done"
                : para.pending
                  ? "pending"
                  : para.error
                    ? "error"
                    : "idle";
              return (
                <div key={para.id} class="pdf-para" data-state={state}>
                  {viewMode !== "chinese" || !para.translation ? (
                    <p class="pdf-para-src">{para.source}</p>
                  ) : null}
                  {viewMode !== "original" && para.translation ? (
                    <p class="pdf-para-tr" lang={targetLang}>
                      {para.translation}
                    </p>
                  ) : null}
                  {viewMode !== "original" && para.pending ? (
                    <span class="pdf-para-skeleton" aria-hidden="true">
                      <span />
                      <span />
                    </span>
                  ) : null}
                  {state === "error" ? (
                    <div class="pdf-para-error">
                      <StatusDot tone="error">
                        {resolvePageError(para.error, lang).message}
                      </StatusDot>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={translating}
                        onClick={() => onTranslateSubset([para])}
                      >
                        {en ? "Retry" : "重试"}
                      </Button>
                    </div>
                  ) : null}
                  {para.translation && originText ? (
                    <div class="pdf-para-meta">
                      <StatusDot
                        tone={
                          originText.tone === "warning" ? "warning" : "idle"
                        }
                        title={originText.detail}
                      >
                        {originText.title}
                        {originText.detail ? (
                          <span class="qy-mono"> · {originText.detail}</span>
                        ) : null}
                      </StatusDot>
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </div>
    </section>
  );
}
