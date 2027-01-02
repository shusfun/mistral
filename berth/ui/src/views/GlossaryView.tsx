import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExtAnchoredMenu,
  ExtBanner,
  ExtButton,
  ExtConfirmDialog,
  ExtDataTable,
  ExtEmptyState,
  ExtFilterBar,
  ExtIconButton,
  ExtSearchField,
  ExtSegmented,
  ExtSelect,
  ExtSkeletonPanel,
  ExtStatusBadge,
  ExtTextArea,
  ExtToolbar,
  ExtToolbarSpacer,
  type ExtAnchoredMenuItem,
  type ExtBannerError,
  type ExtDataTableSort,
  type ExtMenuAnchorPoint,
  type ExtensionFilesApi,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  copyToClipboard,
  getTargetLanguageOptions,
  isServiceOfflineError,
  parseGlossaryImportText,
  routeTone,
  splitNonEmptyLines,
  statusLabel,
  toBannerError,
  type NotifyToast,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type {
  GlossaryCurateConfigView,
  GlossaryEntryView,
  GlossaryListResponse,
  PackSummary,
  RevisionItem,
} from "../types";
import {
  GlossaryCurateSection,
  GlossaryImportDialog,
  GlossaryRowMenuButton,
  GlossaryTermDialog,
  type TermFormDraft,
} from "./GlossaryDialogs";
import { GlossaryPacksSection } from "./GlossaryPacksSection";
import { GlossaryRevisionsSection, type RevisionDraft } from "./GlossaryRevisionsSection";

export interface GlossaryViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly files?: ExtensionFilesApi;
  readonly defaultTargetLang: string;
  readonly serviceOffline?: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly onToast?: NotifyToast;
}

type GlossarySubTab = "terms" | "curate" | "packs" | "revisions";
type TermFilter = "all" | "pending" | "keep_original" | "manual" | "auto" | "seed";

export function GlossaryView({
  api,
  t,
  files,
  defaultTargetLang,
  serviceOffline = false,
  onRefresh,
  onToast,
}: GlossaryViewProps): ReactNode {
  const [subTab, setSubTab] = useState<GlossarySubTab>("terms");
  const [targetLang, setTargetLang] = useState<string>(defaultTargetLang || "zh-CN");
  const [glossary, setGlossary] = useState<GlossaryListResponse | null>(null);
  const [packs, setPacks] = useState<PackSummary[]>([]);
  const [revisions, setRevisions] = useState<RevisionItem[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [query, setQuery] = useState<string>("");
  const [filter, setFilter] = useState<TermFilter>("all");
  const [termSort, setTermSort] = useState<ExtDataTableSort>({ key: "en", dir: "asc" });
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [termForm, setTermForm] = useState<TermFormDraft | null>(null);
  const [importOpen, setImportOpen] = useState<boolean>(false);
  const [importText, setImportText] = useState<string>("");
  const [protectedText, setProtectedText] = useState<string>("");
  const [curateDraft, setCurateDraft] = useState<GlossaryCurateConfigView | null>(null);
  const [revForm, setRevForm] = useState<RevisionDraft | null>(null);
  const [clearRevOpen, setClearRevOpen] = useState<boolean>(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);
  const [dialogError, setDialogError] = useState<ExtBannerError | null>(null);
  const [termMenu, setTermMenu] = useState<{ anchor: ExtMenuAnchorPoint; entry: GlossaryEntryView } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [gRes, pRes, rRes] = await Promise.all([
        api.glossaryList(targetLang),
        api.packsList(),
        api.revisionsList(100),
      ]);
      setGlossary(gRes);
      const baseProtected = gRes.protected_terms_global ?? gRes.protected_terms ?? [];
      setProtectedText(baseProtected.join("\n"));
      setCurateDraft(gRes.curate_config);
      setPacks(pRes.packs ?? []);
      setRevisions(rRes.items ?? rRes.revisions ?? []);
    } catch (err) {
      if (!(serviceOffline && isServiceOfflineError(err))) {
        setBanner(toBannerError(err, t));
      }
    } finally {
      setLoading(false);
    }
  }, [api, serviceOffline, targetLang, t]);

  useEffect(() => {
    if (serviceOffline) return;
    void load();
  }, [load, serviceOffline]);

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    const dir = termSort.dir === "desc" ? -1 : 1;
    return (glossary?.entries ?? [])
      .filter((e) => e.status !== "rejected")
      .filter((e) => {
        if (filter === "pending") return e.status === "pending";
        if (filter === "keep_original") return e.keep_original;
        if (filter === "manual" || filter === "auto" || filter === "seed") return e.source === filter;
        return true;
      })
      .filter((e) => !q || e.en.toLowerCase().includes(q) || (e.translation ?? "").toLowerCase().includes(q))
      .sort((a, b) => {
        switch (termSort.key) {
          case "tr":
            return (a.keep_original ? a.en : a.translation).localeCompare(b.keep_original ? b.en : b.translation) * dir;
          case "src":
            return a.source.localeCompare(b.source) * dir;
          case "st":
            return a.status.localeCompare(b.status) * dir;
          default:
            return a.en.localeCompare(b.en) * dir;
        }
      });
  }, [glossary?.entries, filter, query, termSort]);

  const openTermForm = (draft: TermFormDraft) => {
    setDialogError(null);
    setTermForm(draft);
  };

  const closeTermForm = () => {
    setDialogError(null);
    setTermForm(null);
  };

  const saveTerm = async () => {
    if (!termForm || !termForm.en.trim()) return;
    setBusy("save-term");
    setDialogError(null);
    try {
      await api.glossarySave({
        id: termForm.id,
        en: termForm.en.trim(),
        target_lang: targetLang,
        translation: termForm.keepOriginal ? termForm.en.trim() : termForm.translation.trim(),
        keep_original: termForm.keepOriginal,
      });
      setTermForm(null);
      onToast?.(t("common.saved"), "ok");
      await load();
      await onRefresh();
    } catch (err) {
      setDialogError(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const runBatch = async (action: "adopt" | "reject" | "delete") => {
    const ids = selectedIds.map((s) => Number(s)).filter((n) => Number.isFinite(n) && n > 0);
    if (ids.length === 0) return;
    setBusy(`batch:${action}`);
    setBanner(null);
    try {
      const res = await api.glossaryBatch(action, ids);
      setSelectedIds([]);
      onToast?.(t("glossary.batchDone", { done: res.done, failed: (res.failed ?? []).length }), "ok");
      await load();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const runImport = async () => {
    setBusy("import");
    setDialogError(null);
    try {
      const entries = parseGlossaryImportText(importText);
      if (entries.length === 0) return;
      const res = await api.glossaryImport(targetLang, entries);
      setImportOpen(false);
      setImportText("");
      onToast?.(t("glossary.importDone", { count: res.imported ?? res.count ?? entries.length }), "ok");
      await load();
    } catch (err) {
      setDialogError(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const saveProtected = async () => {
    setBusy("protected");
    setBanner(null);
    try {
      await api.settingsSave({ protected_terms: splitNonEmptyLines(protectedText) });
      onToast?.(t("common.saved"), "ok");
      await load();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const saveCurate = async () => {
    if (!curateDraft) return;
    setBusy("curate-save");
    setBanner(null);
    try {
      await api.glossaryCurateConfig({ ...curateDraft });
      onToast?.(t("common.saved"), "ok");
      await load();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const runCurateNow = () => {
    setBusy("curate-run");
    setBanner(null);
    void api.glossaryCurateRun(targetLang)
      .then(() => {
        onToast?.(t("glossary.curateStarted"), "info");
        return load();
      })
      .catch((err) => setBanner(toBannerError(err, t)))
      .finally(() => setBusy(null));
  };

  const undoCurateBatch = (batchId: string) => {
    void api.glossaryUndoBatch(batchId)
      .then(() => {
        onToast?.(t("glossary.curateUndone"), "ok");
        return load();
      })
      .catch((err) => setBanner(toBannerError(err, t)));
  };

  const saveRevision = async () => {
    if (!revForm || !revForm.source.trim() || !revForm.translation.trim()) return;
    setBusy("rev-save");
    setDialogError(null);
    try {
      await api.revisionSave({
        source: revForm.source.trim(),
        translation: revForm.translation.trim(),
        source_lang: "auto",
        target_lang: targetLang,
        domain: revForm.domain.trim() || undefined,
      });
      setRevForm(null);
      onToast?.(t("common.saved"), "ok");
      await load();
    } catch (err) {
      setDialogError(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const exportTermsJson = async () => {
    const payload = filteredEntries.map((e) => ({
      en: e.en,
      translation: e.translation,
      keep_original: e.keep_original,
    }));
    if (await copyToClipboard(JSON.stringify(payload, null, 2))) {
      onToast?.(t("common.copied"), "info");
    }
  };

  const buildTermMenuItems = (entry: GlossaryEntryView): ExtAnchoredMenuItem[] => {
    const items: ExtAnchoredMenuItem[] = [];
    if (entry.status === "pending") {
      items.push({
        label: t("common.edit"),
        icon: "edit",
        action: () => openTermForm({
          id: entry.id,
          en: entry.en,
          translation: entry.translation,
          keepOriginal: entry.keep_original,
        }),
      });
    }
    items.push({
      label: t("common.delete"),
      icon: "trash",
      danger: true,
      dividerBefore: items.length > 0,
      action: () => {
        void api.glossaryDelete(entry.id)
          .then(() => load())
          .catch((err) => setBanner(toBannerError(err, t)));
      },
    });
    return items;
  };

  const showSkeleton = !serviceOffline && !glossary && loading;

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("glossary.title")}</h2>
          <p className="ms-subtitle">{t("glossary.subtitle")}</p>
        </div>
        <div className="ms-row">
          <div className="ms-field-inline">
            <span className="ms-field-label">{t("translate.targetLang")}</span>
            <ExtSelect
              label={t("translate.targetLang")}
              value={targetLang}
              options={getTargetLanguageOptions(t)}
              onChange={setTargetLang}
            />
          </div>
          <ExtSegmented<GlossarySubTab>
            ariaLabel={t("glossary.title")}
            value={subTab}
            onChange={setSubTab}
            options={[
              { value: "terms", label: t("glossary.tab.terms"), count: filteredEntries.length },
              { value: "curate", label: t("glossary.tab.curate") },
              { value: "packs", label: t("glossary.tab.packs"), count: packs.length },
              { value: "revisions", label: t("glossary.tab.revisions"), count: revisions.length },
            ]}
          />
          <ExtButton icon="refresh" size="sm" variant="secondary" onClick={() => void load()}>
            {t("common.refresh")}
          </ExtButton>
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />
      {showSkeleton ? <ExtSkeletonPanel variant="table" rows={6} /> : null}

      {!showSkeleton && subTab === "terms" ? (
        <div className="ms-stack">
          <ExtToolbar ariaLabel={t("glossary.tab.terms")}>
            <ExtSearchField value={query} onChange={setQuery} label={t("common.search")} placeholder={t("common.search")} />
            <ExtFilterBar<TermFilter>
              ariaLabel={t("glossary.tab.terms")}
              value={filter}
              onChange={(next) => setFilter(Array.isArray(next) ? (next[0] ?? "all") : next)}
              options={[
                { value: "all", label: t("glossary.filter.all") },
                { value: "pending", label: t("glossary.filter.pending") },
                { value: "keep_original", label: t("glossary.filter.keepOriginal") },
                { value: "manual", label: t("glossary.filter.manual") },
                { value: "auto", label: t("glossary.filter.auto") },
                { value: "seed", label: t("glossary.filter.seed") },
              ]}
            />
            <ExtToolbarSpacer />
            <ExtButton icon="plus" variant="primary" onClick={() => openTermForm({ en: "", translation: "", keepOriginal: false })}>
              {t("glossary.addTerm")}
            </ExtButton>
            <ExtButton variant="secondary" onClick={() => { setDialogError(null); setImportOpen(true); }}>
              {t("glossary.importBtn")}
            </ExtButton>
            <ExtButton icon="copy" variant="secondary" onClick={() => void exportTermsJson()}>
              {t("glossary.exportBtn")}
            </ExtButton>
          </ExtToolbar>

          {selectedIds.length > 0 ? (
            <div className="ms-row">
              <ExtButton variant="secondary" busy={busy === "batch:adopt"} onClick={() => void runBatch("adopt")}>
                {t("glossary.batchAdopt")}
              </ExtButton>
              <ExtButton variant="secondary" busy={busy === "batch:reject"} onClick={() => void runBatch("reject")}>
                {t("glossary.batchReject")}
              </ExtButton>
              <ExtButton variant="danger" busy={busy === "batch:delete"} onClick={() => void runBatch("delete")}>
                {t("glossary.batchDelete")}
              </ExtButton>
            </div>
          ) : null}

          <div className="ms-card">
            <div className="ms-table-wrap">
              <ExtDataTable<GlossaryEntryView>
                ariaLabel={t("glossary.tab.terms")}
                columns={[
                  { key: "en", header: t("glossary.field.en"), width: "minmax(0, 28fr)", mono: true, sortValue: (e) => e.en, render: (e) => e.en },
                  { key: "tr", header: t("glossary.field.translation"), width: "minmax(0, 30fr)", sortValue: (e) => (e.keep_original ? e.en : e.translation), render: (e) => (e.keep_original ? e.en : e.translation) },
                  { key: "src", header: t("overview.col.sourceKind"), width: "minmax(0, 16fr)", sortValue: (e) => e.source, render: (e) => e.source },
                  { key: "st", header: t("common.status"), width: "minmax(0, 26fr)", sortValue: (e) => e.status, render: (e) => <ExtStatusBadge tone={routeTone(e.status)} label={statusLabel(e.status, t)} /> },
                ]}
                rows={filteredEntries}
                getRowId={(e) => String(e.id)}
                selectionMode="multi"
                selectedIds={selectedIds}
                onSelectionChange={setSelectedIds}
                sort={termSort}
                onSortChange={setTermSort}
                hideHeaderWhenEmpty
                rowActionsReveal="hover"
                empty={<ExtEmptyState summary={t("common.empty")} />}
                rowActions={(e) => (
                  <div className="ms-row">
                    {e.status === "pending" ? (
                      <>
                        <ExtIconButton
                          icon="check"
                          label={t("glossary.adopt")}
                          onClick={() => void api.glossaryAdopt(e.id).then(() => load()).then(() => onRefresh()).catch((err) => setBanner(toBannerError(err, t)))}
                        />
                        <ExtIconButton
                          icon="close"
                          label={t("glossary.reject")}
                          onClick={() => void api.glossaryReject(e.id).then(() => load()).then(() => onRefresh()).catch((err) => setBanner(toBannerError(err, t)))}
                        />
                      </>
                    ) : (
                      <ExtIconButton
                        icon="edit"
                        label={t("common.edit")}
                        onClick={() => openTermForm({ id: e.id, en: e.en, translation: e.translation, keepOriginal: e.keep_original })}
                      />
                    )}
                    <GlossaryRowMenuButton
                      label={t("common.moreActions")}
                      expanded={termMenu?.entry.id === e.id}
                      onOpen={(anchor) => setTermMenu({ anchor, entry: e })}
                    />
                  </div>
                )}
              />
            </div>
          </div>

          <div className="ms-card">
            <h3 className="ms-section-title">{t("glossary.protectedTitle")}</h3>
            <p className="ms-muted">{t("glossary.protectedHint")}</p>
            <ExtTextArea rows={4} value={protectedText} onChange={(e) => setProtectedText(e.target.value)} aria-label={t("glossary.protectedTitle")} />
            <div className="ms-row">
              <ExtButton variant="secondary" busy={busy === "protected"} onClick={() => void saveProtected()}>
                {t("glossary.protectedSave")}
              </ExtButton>
            </div>
          </div>
        </div>
      ) : null}

      {!showSkeleton && subTab === "curate" && curateDraft ? (
        <GlossaryCurateSection
          t={t}
          draft={curateDraft}
          batches={glossary?.batches ?? []}
          busy={busy}
          onChangeDraft={setCurateDraft}
          onSave={() => void saveCurate()}
          onRunNow={runCurateNow}
          onUndoBatch={undoCurateBatch}
        />
      ) : null}

      {!showSkeleton && subTab === "packs" ? (
        <GlossaryPacksSection
          api={api}
          t={t}
          files={files}
          packs={packs}
          onBanner={setBanner}
          onToast={onToast}
          onReload={load}
        />
      ) : null}

      {!showSkeleton && subTab === "revisions" ? (
        <GlossaryRevisionsSection
          t={t}
          revisions={revisions}
          revForm={revForm}
          busy={busy}
          error={dialogError}
          onOpenForm={() => { setDialogError(null); setRevForm({ source: "", translation: "", domain: "" }); }}
          onChangeForm={(next) => { if (!next) setDialogError(null); setRevForm(next); }}
          onSave={() => void saveRevision()}
          onDelete={(key) => void api.revisionDelete({ key }).then(() => load()).catch((err) => setBanner(toBannerError(err, t)))}
          onRequestClearAll={() => setClearRevOpen(true)}
        />
      ) : null}

      <GlossaryTermDialog
        draft={termForm}
        busy={busy === "save-term"}
        error={dialogError}
        t={t}
        onChange={setTermForm}
        onSubmit={() => void saveTerm()}
        onClose={closeTermForm}
      />

      <GlossaryImportDialog
        open={importOpen}
        value={importText}
        busy={busy === "import"}
        error={dialogError}
        t={t}
        onChange={setImportText}
        onSubmit={() => void runImport()}
        onClose={() => { setDialogError(null); setImportOpen(false); }}
      />

      {termMenu ? (
        <ExtAnchoredMenu
          anchor={termMenu.anchor}
          label={t("common.moreActions")}
          size="compact"
          items={buildTermMenuItems(termMenu.entry)}
          onClose={() => setTermMenu(null)}
        />
      ) : null}

      <ExtConfirmDialog
        open={clearRevOpen}
        title={t("glossary.revClearTitle")}
        consequence={t("glossary.revClearBody")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        danger
        onConfirm={() => {
          void api.revisionDelete({ clear: true })
            .then(() => { setClearRevOpen(false); return load(); })
            .catch((err) => setBanner(toBannerError(err, t)));
        }}
        onCancel={() => setClearRevOpen(false)}
      />
    </div>
  );
}
