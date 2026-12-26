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
  IconCopy,
  IconFileText,
  IconSettings,
  IconSquare,
  IconTranslate,
  IconUpload,
  SegmentedControl,
  Select,
  ToastViewport,
  applyTheme,
  feedbackStore,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import sharedRules from "@shared/translation-rules.json";
import { childTrace, newTrace } from "../trace";
import { sendRpc, recordTrace } from "../options-app/rpc";
import { splitSegments } from "../segments";
import { rebuildPdfParagraphEntries } from "./paragraphs";
import {
  describeOrigin,
  originFromSegment,
  type TranslationOrigin,
} from "../inpage/origin";
import { DEFAULT_UI_LANG, resolvePageError } from "../inpage/errors-lite";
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
  verbatim?: boolean;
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
  const [visible, setVisible] = useState(typeof IntersectionObserver === "undefined");

  useEffect(() => {
    const el = canvasRef.current;
    if (!el || visible || typeof IntersectionObserver === "undefined") return;
    // Defer PDF canvas rasterization until page enters the viewport (E-14).
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible || !pdfDoc) return;
    let cancelled = false;
    let renderTask: any = null;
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
        renderTask = page.render({ canvasContext: ctx, viewport });
        await renderTask.promise;
      } catch {
        // ignore cancelled render
      }
    })();
    return () => {
      cancelled = true;
      try {
        renderTask?.cancel?.();
      } catch {
        // ignore cancel error
      }
    };
  }, [pdfDoc, pageNumber, visible]);

  return <canvas ref={canvasRef} class="pdf-canvas" />;
}

function PdfApp() {
  const store = useFeedbackStore();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pdfDocRef = useRef<any>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [lang, setLang] = useState<UiLang>(DEFAULT_UI_LANG);
  const langRef = useRef<UiLang>(lang);
  langRef.current = lang;
  const [viewMode, setViewMode] = useState<
    "bilingual" | "chinese" | "original"
  >("bilingual");
  const [targetLang, setTargetLang] = useState("zh-CN");
  const [translatedLang, setTranslatedLang] = useState<string | null>(null);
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
        const resolvedLang: UiLang = cfg["ui.locale"] === "en" ? "en" : DEFAULT_UI_LANG;
        langRef.current = resolvedLang;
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
            resolvedLang,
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
        feedbackStore.reportError("pdf", err, langRef.current);
      }
    })();
    return () => {
      abortRef.current?.abort();
      const prevDoc = pdfDocRef.current;
      pdfDocRef.current = null;
      void prevDoc?.destroy?.().catch?.(() => {});
    };
  }, []);

  const loadPdfFromSource = async (
    src: { data?: Uint8Array; url?: string },
    label: string,
    overrideLang?: UiLang,
  ) => {
    const activeLang = overrideLang ?? langRef.current;
    const activeEn = activeLang === "en";
    await runTracked({ key: "pdf:load", scope: "pdf", lang: activeLang }, async () => {
      abortRef.current?.abort();
      const prevDoc = pdfDocRef.current;
      pdfDocRef.current = null;
      if (prevDoc) {
        await prevDoc.destroy?.().catch?.(() => {});
      }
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
        const rebuilt = rebuildPdfParagraphEntries(content.items);
        const pageParagraphs: PdfParagraph[] = [];
        let idx = 0;
        for (const entry of rebuilt) {
          if (entry.verbatim) {
            pageParagraphs.push({
              id: `p${p}-${idx++}`,
              page: p,
              source: entry.merged,
              verbatim: true,
            });
          } else {
            for (const text of splitSegments(entry.merged, 3000)) {
              pageParagraphs.push({
                id: `p${p}-${idx++}`,
                page: p,
                source: text,
              });
            }
          }
        }
        loadedPages.push({
          pageNumber: p,
          paragraphs: pageParagraphs,
        });
      }
      setPages(loadedPages);
      setTranslatedLang(null);
      const totalParas = loadedPages.reduce(
        (acc, p) => acc + p.paragraphs.length,
        0,
      );
      feedbackStore.setBanner("pdf", {
        tone: "success",
        message: activeEn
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
    const translatable = subset.filter((p) => !p.verbatim);
    if (!translatable.length || translating) return;
    subset = translatable;
    const ac = new AbortController();
    abortRef.current = ac;
    setTranslating(true);
    const rootTrace = newTrace();
    void recordTrace(rootTrace, "pdf.translate.start", {
      outcome: "started",
      items: subset.length,
    });
    let failed = 0;
    let activeChunkIds = new Set<string>();
    const activeLang = langRef.current;
    const activeEn = activeLang === "en";
    try {
      let done = 0;
      const batchSize = 8;
      for (let i = 0; i < subset.length; i += batchSize) {
        if (ac.signal.aborted) break;
        const chunk = subset.slice(i, i + batchSize);
        setProgress({ done, total: subset.length });
        const chunkIds = new Set(chunk.map((c) => c.id));
        activeChunkIds = chunkIds;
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
          sourceKinds?: (string | undefined)[];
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
                  source_kind: res.sourceKinds?.[idx],
                  route_id: route?.id,
                  route_label: route?.label,
                  model: route?.model,
                })
              : undefined,
            error: tr ? undefined : res.errors?.[idx] || "translation_failed",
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
        activeChunkIds = new Set();
        done += chunk.length;
      }
      if (!ac.signal.aborted) {
        if (done > 0 && failed < done) {
          setTranslatedLang(targetLang);
        }
        if (failed) {
          feedbackStore.setBanner("pdf", {
            tone: "warning",
            message: activeEn
              ? `${failed} paragraphs failed. Retry untranslated paragraphs.`
              : `${failed} 个段落未能翻译，可重试待译段落。`,
          });
        } else {
          toast(
            activeEn
              ? `Translated ${subset.length} paragraph(s).`
              : `已完成 ${subset.length} 个段落翻译。`,
            "success",
          );
        }
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        const errCode = err instanceof Error ? err.message : "translation_failed";
        if (activeChunkIds.size > 0) {
          // Mark the failed batch paragraphs with the error so retry is visible per paragraph (E-14).
          const failedIds = activeChunkIds;
          failed += failedIds.size;
          setPages((prev) =>
            prev.map((pg) => ({
              ...pg,
              paragraphs: pg.paragraphs.map((para) =>
                failedIds.has(para.id)
                  ? { ...para, pending: false, error: errCode }
                  : para,
              ),
            })),
          );
        }
        feedbackStore.reportError("pdf", err, langRef.current);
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
  const translatableParagraphs = allParagraphs.filter((p) => !p.verbatim);
  const untranslatedParagraphs = translatableParagraphs.filter(
    (p) => !p.translation,
  );
  const translatedParagraphs = translatableParagraphs.filter(
    (p) => Boolean(p.translation),
  );
  const langChanged =
    translatedLang !== null &&
    translatedParagraphs.length > 0 &&
    targetLang !== translatedLang;
  const targetLangOptions = sharedRules.targetLanguages.map((l) => ({
    value: l.code,
    label: en ? l.enLabel : l.zhLabel,
  }));

  const handleCopyAll = async () => {
    const content = translatedParagraphs
      .map((p) => (p.translation || "").trim())
      .filter(Boolean)
      .join("\n\n");
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      toast(
        en
          ? `Copied ${translatedParagraphs.length} translated paragraph(s).`
          : `已复制全部译文（${translatedParagraphs.length} 段）。`,
        "success",
        { dedupeKey: "pdf-copy-all" },
      );
    } catch {
      feedbackStore.setBanner("pdf", {
        tone: "error",
        message: en
          ? "Could not copy to clipboard. Check browser clipboard permission."
          : "无法写入剪贴板，请检查浏览器权限后重试。",
        autoDismissMs: 0,
      });
    }
  };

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
            <>
              <div class="pdf-topbar-select">
                <Select
                  aria-label={en ? "Target language" : "目标语言"}
                  value={targetLang}
                  disabled={translating}
                  options={targetLangOptions}
                  onValueChange={(v) => setTargetLang(v)}
                />
              </div>
              <SegmentedControl
                value={viewMode}
                onChange={(v) => setViewMode(v)}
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
            busy={store.isBusy("pdf:load")}
            disabled={translating}
            onClick={() => fileInputRef.current?.click()}
          >
            {en ? "Open PDF" : "打开 PDF"}
          </Button>
          {pages.length > 0 ? (
            <>
              <Button
                size="sm"
                icon={<IconCopy size={14} />}
                disabled={translating || translatedParagraphs.length === 0}
                onClick={() => void handleCopyAll()}
              >
                {en ? "Copy all" : "复制全部译文"}
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon={<IconTranslate size={14} />}
                busy={translating}
                disabled={
                  !langChanged && untranslatedParagraphs.length === 0
                }
                onClick={() =>
                  void translateParagraphSubset(
                    langChanged
                      ? translatableParagraphs
                      : untranslatedParagraphs,
                  )
                }
              >
                {langChanged
                  ? en
                    ? `Retranslate (${translatableParagraphs.length})`
                    : `重新翻译（${translatableParagraphs.length}）`
                  : en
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
              // Open settings in a new tab so translated PDF state is never lost (E-14).
              window.open(chrome.runtime.getURL("options.html"), "_blank", "noopener");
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
                    pg.paragraphs.every(
                      (p) => Boolean(p.translation) || Boolean(p.verbatim),
                    )
                  }
                  onClick={() =>
                    void translateParagraphSubset(
                      pg.paragraphs.filter((p) => !p.translation && !p.verbatim),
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
                      if (para.verbatim) {
                        return (
                          <div
                            key={para.id}
                            class="pdf-para"
                            data-state="verbatim"
                          >
                            <div class="pdf-para-verbatim-head">
                              <Badge tone="neutral">{en ? "Code" : "代码"}</Badge>
                            </div>
                            <pre class="pdf-para-code"><code>{para.source}</code></pre>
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
