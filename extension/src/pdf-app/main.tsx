import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import * as pdfjsLib from "pdfjs-dist";
import "@shared/design-system/tokens.css";
import "@shared/design-system/components.css";
import "../ui/tokens-ladder.css";
import "../ui/pages.css";
import "./pdf.css";
import {
  Badge,
  Button,
  ConfirmHost,
  FeedbackBanner,
  IconFileText,
  IconSettings,
  IconSquare,
  IconTranslate,
  IconUpload,
  SegmentedControl,
  ToastViewport,
  applyTheme,
  feedbackStore,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import { childTrace, newTrace } from "../trace";
import { sendRpc, recordTrace } from "../options-app/rpc";
import { splitSegments } from "../segments";
import { rebuildPdfParagraphs } from "./paragraphs";
import {
  describeOrigin,
  originFromSegment,
  type TranslationOrigin,
} from "../inpage/origin";
import { resolvePageError } from "../inpage/errors-lite";
import { StatusDot } from "../ui/status";
import type { SettingsView } from "../options-app/types";

pdfjsLib.GlobalWorkerOptions.workerSrc =
  typeof chrome !== "undefined" && chrome.runtime?.getURL
    ? chrome.runtime.getURL("assets/pdf.worker.min.mjs")
    : "./assets/pdf.worker.min.mjs";

interface PdfParagraph {
  id: string;
  page: number;
  source: string;
  translation?: string;
  origin?: TranslationOrigin;
  pending?: boolean;
  error?: string;
}

interface PdfPageData {
  pageNumber: number;
  paragraphs: PdfParagraph[];
}

function PdfCanvasPreview({
  pdfDoc,
  pageNumber,
}: {
  pdfDoc: any;
  pageNumber: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled || !canvasRef.current) return;
        const viewport = page.getViewport({ scale: 1.15 });
        const canvas = canvasRef.current;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: ctx, viewport }).promise;
      } catch {
        // ignore cancelled render
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfDoc, pageNumber]);

  return <canvas ref={canvasRef} class="pdf-canvas" />;
}

function PdfApp() {
  const store = useFeedbackStore();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pdfDocRef = useRef<any>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [lang, setLang] = useState<UiLang>("zh-CN");
  const [viewMode, setViewMode] = useState<
    "bilingual" | "chinese" | "original"
  >("bilingual");
  const [targetLang, setTargetLang] = useState("zh-CN");
  const [docTitle, setDocTitle] = useState("");
  const [pages, setPages] = useState<PdfPageData[]>([]);
  const [translating, setTranslating] = useState(false);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  const en = lang === "en";

  useEffect(() => {
    void (async () => {
      try {
        const cfg = await sendRpc<SettingsView>("PRIVATE");
        const resolvedLang: UiLang = cfg["ui.locale"] === "en" ? "en" : "zh-CN";
        setLang(resolvedLang);
        applyTheme(cfg["ui.theme"] || "system");
        if (cfg.mode === "chinese" || cfg.mode === "bilingual") {
          setViewMode(cfg.mode);
        }
        if (cfg.targetLang) setTargetLang(cfg.targetLang);

        const params = new URLSearchParams(location.search);
        const fileParam = params.get("file");
        if (fileParam && /^https?:/i.test(fileParam)) {
          await loadPdfFromSource(
            { url: fileParam },
            fileParam.split("/").pop() || "PDF",
          );
        } else if (fileParam && fileParam.startsWith("file:")) {
          feedbackStore.setBanner("pdf", {
            tone: "info",
            message:
              resolvedLang === "en"
                ? "Select the local PDF file below to read & translate offline (browsers restrict direct file:// fetch)."
                : "由于浏览器限制直接读取 file:// 链接，请点击「打开 PDF」选择该文件即可离线阅读与翻译。",
            autoDismissMs: 0,
          });
        }
      } catch (err) {
        feedbackStore.reportError("pdf", err, lang);
      }
    })();
  }, []);

  const loadPdfFromSource = async (
    src: { data?: Uint8Array; url?: string },
    label: string,
  ) => {
    await runTracked({ key: "pdf:load", scope: "pdf", lang }, async () => {
      abortRef.current?.abort();
      const loadingTask = pdfjsLib.getDocument({
        ...src,
      });
      const doc = await loadingTask.promise;
      pdfDocRef.current = doc;
      setDocTitle(label);

      const loadedPages: PdfPageData[] = [];
      for (let p = 1; p <= doc.numPages; p++) {
        const page = await doc.getPage(p);
        const content = await page.getTextContent();
        const merged = rebuildPdfParagraphs(content.items).flatMap((text) =>
          splitSegments(text, 3000),
        );
        loadedPages.push({
          pageNumber: p,
          paragraphs: merged.map((text, idx) => ({
            id: `p${p}-${idx}`,
            page: p,
            source: text,
          })),
        });
      }
      setPages(loadedPages);
      const totalParas = loadedPages.reduce(
        (acc, p) => acc + p.paragraphs.length,
        0,
      );
      feedbackStore.setBanner("pdf", {
        tone: "success",
        message: en
          ? `Loaded "${label}" (${doc.numPages} page(s), ${totalParas} paragraph(s)).`
          : `已加载「${label}」（共 ${doc.numPages} 页，提取 ${totalParas} 个段落）。`,
      });
    });
  };

  const handleFileBytes = async (file: File) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    await loadPdfFromSource({ data: bytes }, file.name);
  };

  const handleFilePick = async (e: Event) => {
    const file = (e.currentTarget as HTMLInputElement).files?.[0];
    if (!file) return;
    await handleFileBytes(file);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const translateParagraphSubset = async (subset: PdfParagraph[]) => {
    if (!subset.length || translating) return;
    const ac = new AbortController();
    abortRef.current = ac;
    setTranslating(true);
    const rootTrace = newTrace();
    void recordTrace(rootTrace, "pdf.translate.start", {
      outcome: "started",
      items: subset.length,
    });
    let failed = 0;
    try {
      let done = 0;
      const batchSize = 8;
      for (let i = 0; i < subset.length; i += batchSize) {
        if (ac.signal.aborted) break;
        const chunk = subset.slice(i, i + batchSize);
        setProgress({ done, total: subset.length });
        const chunkIds = new Set(chunk.map((c) => c.id));
        setPages((prev) =>
          prev.map((pg) => ({
            ...pg,
            paragraphs: pg.paragraphs.map((para) =>
              chunkIds.has(para.id)
                ? { ...para, pending: true, error: undefined }
                : para,
            ),
          })),
        );
        const batchTrace = childTrace(rootTrace, {
          batchId: crypto.randomUUID(),
        });
        const res = await sendRpc<{
          translations: (string | null)[];
          channels?: string[];
          routes?: ({ id: string; label?: string; model?: string } | null)[];
          errors?: (string | undefined)[];
        }>(
          "TRANSLATE",
          {
            sources: chunk.map((c) => c.source),
            domain: "https://qingyi.pdf.local",
            sourceLang: "auto",
            targetLang,
            priority: 1,
            trace: batchTrace,
          },
          { signal: ac.signal, timeoutMs: 90_000 },
        );

        const updates = new Map<string, Partial<PdfParagraph>>();
        chunk.forEach((item, idx) => {
          const tr = res.translations[idx];
          if (!tr) failed++;
          const route = res.routes?.[idx];
          updates.set(item.id, {
            translation: tr ?? undefined,
            pending: false,
            origin: tr
              ? originFromSegment({
                  channel: res.channels?.[idx],
                  route_id: route?.id,
                  route_label: route?.label,
                  model: route?.model,
                })
              : undefined,
            error: tr ? undefined : res.errors?.[idx] || "TRANSLATION_FAILED",
          });
        });
        setPages((prev) =>
          prev.map((pg) => ({
            ...pg,
            paragraphs: pg.paragraphs.map((para) =>
              updates.has(para.id)
                ? { ...para, ...updates.get(para.id)! }
                : para,
            ),
          })),
        );
        done += chunk.length;
      }
      if (!ac.signal.aborted) {
        if (failed) {
          feedbackStore.setBanner("pdf", {
            tone: "warning",
            message: en
              ? `${failed} paragraphs failed. Retry untranslated paragraphs.`
              : `${failed} 个段落未能翻译，可重试待译段落。`,
          });
        } else {
          toast(
            en
              ? `Translated ${subset.length} paragraph(s).`
              : `已完成 ${subset.length} 个段落翻译。`,
            "success",
          );
        }
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        feedbackStore.reportError("pdf", err, lang);
      }
    } finally {
      await recordTrace(rootTrace, "pdf.translate.end", {
        outcome: ac.signal.aborted
          ? "cancelled"
          : failed
            ? "fallback"
            : "complete",
        items: subset.length,
      });
      setTranslating(false);
      setProgress(null);
      setPages((prev) =>
        prev.map((pg) => ({
          ...pg,
          paragraphs: pg.paragraphs.map((para) =>
            para.pending ? { ...para, pending: false } : para,
          ),
        })),
      );
    }
  };

  const allParagraphs = pages.flatMap((p) => p.paragraphs);
  const untranslatedParagraphs = allParagraphs.filter((p) => !p.translation);

  return (
    <div
      class="pdf-shell"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const file = e.dataTransfer?.files?.[0];
        if (file && file.name.toLowerCase().endsWith(".pdf")) {
          void handleFileBytes(file);
        }
      }}
    >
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
                {en ? `${pages.length}p` : `${pages.length} 页`}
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
            onChange={(e) => void handleFilePick(e)}
          />
          {pages.length > 0 ? (
            <SegmentedControl
              value={viewMode}
              onChange={(v) => setViewMode(v)}
              options={[
                { value: "bilingual", label: en ? "Bilingual" : "双语对照" },
                { value: "chinese", label: en ? "Translated" : "仅看译文" },
                { value: "original", label: en ? "Original" : "仅看原文" },
              ]}
            />
          ) : null}
          <Button
            size="sm"
            icon={<IconUpload size={14} />}
            busy={store.isBusy("pdf:load")}
            disabled={translating}
            onClick={() => fileInputRef.current?.click()}
          >
            {en ? "Open PDF" : "打开 PDF"}
          </Button>
          {pages.length > 0 ? (
            <>
              <Button
                variant="primary"
                size="sm"
                icon={<IconTranslate size={14} />}
                busy={translating}
                disabled={untranslatedParagraphs.length === 0}
                onClick={() =>
                  void translateParagraphSubset(untranslatedParagraphs)
                }
              >
                {en
                  ? `Translate (${untranslatedParagraphs.length})`
                  : `翻译全文（${untranslatedParagraphs.length}）`}
              </Button>
              {translating ? (
                <Button
                  variant="danger"
                  size="sm"
                  icon={<IconSquare size={13} />}
                  onClick={() => abortRef.current?.abort()}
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
            onClick={() => {
              location.href = chrome.runtime.getURL("options.html");
            }}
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

      <main class="pdf-main">
        <FeedbackBanner scope="pdf" lang={lang} />

        {pages.length === 0 ? (
          <div
            class="pdf-dropzone"
            onClick={() => fileInputRef.current?.click()}
          >
            <span class="pdf-dropzone-icon">
              <IconFileText size={24} />
            </span>
            <strong class="pdf-dropzone-title">
              {en
                ? "Drop a PDF here to read it side by side"
                : "把 PDF 拖到这里，原文译文对照阅读"}
            </strong>
            <p class="pdf-dropzone-desc">
              {en
                ? "Extracts selectable text offline via built-in pdf.js and translates side-by-side using your configured local or cloud service."
                : "文字在本机用 pdf.js 提取，只走本地模型时文档不会离开这台电脑。"}
            </p>
            <Button
              variant="primary"
              icon={<IconUpload size={14} />}
              onClick={(e) => {
                e.stopPropagation();
                fileInputRef.current?.click();
              }}
            >
              {en ? "Choose PDF File" : "选择 PDF 文件"}
            </Button>
          </div>
        ) : (
          pages.map((pg) => (
            <section key={pg.pageNumber} class="pdf-page">
              <div class="pdf-page-head">
                <span class="pdf-page-no">
                  {en ? `Page ${pg.pageNumber}` : `第 ${pg.pageNumber} 页`}
                </span>
                <span class="pdf-page-rule" aria-hidden="true" />
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<IconTranslate size={13} />}
                  disabled={
                    translating ||
                    pg.paragraphs.every((p) => Boolean(p.translation))
                  }
                  onClick={() =>
                    void translateParagraphSubset(
                      pg.paragraphs.filter((p) => !p.translation),
                    )
                  }
                >
                  {en ? "Translate page" : "翻译本页"}
                </Button>
              </div>

              <div class="pdf-columns" data-view={viewMode}>
                <div class="pdf-figure">
                  {pdfDocRef.current ? (
                    <PdfCanvasPreview
                      pdfDoc={pdfDocRef.current}
                      pageNumber={pg.pageNumber}
                    />
                  ) : null}
                </div>
                <div class="pdf-text">
                  {pg.paragraphs.length === 0 ? (
                    <p class="pdf-note">
                      {en
                        ? "No selectable text on this page. Scanned pages can be translated with mistral's screenshot OCR."
                        : "这一页没有可选中的文字，扫描页可以用 mistral 的截图识别翻译。"}
                    </p>
                  ) : (
                    pg.paragraphs.map((para) => {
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
                                onClick={() =>
                                  void translateParagraphSubset([para])
                                }
                              >
                                {en ? "Retry" : "重试"}
                              </Button>
                            </div>
                          ) : null}
                          {para.translation && originText ? (
                            <div class="pdf-para-meta">
                              <StatusDot
                                tone={
                                  originText.tone === "warning"
                                    ? "warning"
                                    : "idle"
                                }
                                title={originText.detail}
                              >
                                {originText.title}
                                {originText.detail ? (
                                  <span class="qy-mono">
                                    {" "}
                                    · {originText.detail}
                                  </span>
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
          ))
        )}
      </main>

      <ConfirmHost lang={lang} />
      <ToastViewport />
    </div>
  );
}

render(<PdfApp />, document.getElementById("app")!);
