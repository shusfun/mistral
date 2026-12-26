import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import * as pdfjsLib from "pdfjs-dist";
import "@shared/design-system/tokens.css";
import "@shared/design-system/components.css";
import "../ui/tokens-ladder.css";
import "../ui/pages.css";
import "./pdf.css";
import {
  Button,
  ConfirmHost,
  FeedbackBanner,
  IconFileText,
  IconUpload,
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
import { originFromSegment } from "../inpage/origin";
import { DEFAULT_UI_LANG } from "../inpage/errors-lite";
import type { SettingsView } from "../options-app/types";
import { PdfPageCard } from "./PdfPageCard";
import { PdfToolbar } from "./PdfToolbar";
import type { PdfPageData, PdfParagraph, PdfViewMode } from "./types";

pdfjsLib.GlobalWorkerOptions.workerSrc =
  typeof chrome !== "undefined" && chrome.runtime?.getURL
    ? chrome.runtime.getURL("assets/pdf.worker.min.mjs")
    : "./assets/pdf.worker.min.mjs";

function PdfApp() {
  const store = useFeedbackStore();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pdfDocRef = useRef<any>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [lang, setLang] = useState<UiLang>(DEFAULT_UI_LANG);
  const langRef = useRef<UiLang>(lang);
  langRef.current = lang;
  const [viewMode, setViewMode] = useState<PdfViewMode>("bilingual");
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
        const resolvedLang: UiLang =
          cfg["ui.locale"] === "en" ? "en" : DEFAULT_UI_LANG;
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
    await runTracked(
      { key: "pdf:load", scope: "pdf", lang: activeLang },
      async () => {
        abortRef.current?.abort();
        const prevDoc = pdfDocRef.current;
        pdfDocRef.current = null;
        if (prevDoc) {
          await prevDoc.destroy?.().catch?.(() => {});
        }
        const loadingTask = pdfjsLib.getDocument({ ...src });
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
          loadedPages.push({ pageNumber: p, paragraphs: pageParagraphs });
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
      },
    );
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
        const errCode =
          err instanceof Error ? err.message : "translation_failed";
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
  const translatedParagraphs = translatableParagraphs.filter((p) =>
    Boolean(p.translation),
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
      <PdfToolbar
        en={en}
        docTitle={docTitle}
        pageCount={pages.length}
        progress={progress}
        fileInputRef={fileInputRef}
        loadingPdf={store.isBusy("pdf:load")}
        translating={translating}
        targetLang={targetLang}
        targetLangOptions={targetLangOptions}
        viewMode={viewMode}
        translatedCount={translatedParagraphs.length}
        untranslatedCount={untranslatedParagraphs.length}
        translatableCount={translatableParagraphs.length}
        langChanged={langChanged}
        onFilePick={(e) => void handleFilePick(e)}
        onTargetLangChange={setTargetLang}
        onViewModeChange={setViewMode}
        onCopyAll={() => void handleCopyAll()}
        onTranslateAll={() =>
          void translateParagraphSubset(
            langChanged ? translatableParagraphs : untranslatedParagraphs,
          )
        }
        onStop={() => abortRef.current?.abort()}
        onOpenSettings={() => {
          // Open settings in a new tab so translated PDF state is never lost (E-14).
          window.open(
            chrome.runtime.getURL("options.html"),
            "_blank",
            "noopener",
          );
        }}
      />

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
            <PdfPageCard
              key={pg.pageNumber}
              page={pg}
              pdfDoc={pdfDocRef.current}
              viewMode={viewMode}
              targetLang={targetLang}
              lang={lang}
              en={en}
              translating={translating}
              onTranslateSubset={(subset) =>
                void translateParagraphSubset(subset)
              }
            />
          ))
        )}
      </main>

      <ConfirmHost lang={lang} />
      <ToastViewport />
    </div>
  );
}

render(<PdfApp />, document.getElementById("app")!);
