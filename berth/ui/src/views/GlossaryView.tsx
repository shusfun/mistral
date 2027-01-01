import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ExtBanner,
  ExtButton,
  ExtConfirmDialog,
  ExtDataTable,
  ExtDecisionCard,
  ExtEmptyState,
  ExtFilterBar,
  ExtQuoteCard,
  ExtSearchField,
  ExtSegmented,
  ExtSelect,
  ExtStatusBadge,
  ExtTextArea,
  type ExtBannerError,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import {
  TARGET_LANGUAGES,
  copyToClipboard,
  formatBytes,
  formatTimestamp,
  parseGlossaryImportText,
  parsePositiveInt,
  routeTone,
  splitNonEmptyLines,
  toBannerError,
  toSuccessBanner,
} from "../helpers";
import type { TranslateFn } from "../i18n";
import type {
  GlossaryCurateConfigView,
  GlossaryEntryView,
  GlossaryListResponse,
  PackSummary,
  RevisionItem,
} from "../types";

export interface GlossaryViewProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly defaultTargetLang: string;
  readonly onRefresh: () => Promise<void>;
}

type GlossarySubTab = "terms" | "curate" | "packs" | "revisions";
type TermFilter = "all" | "pending" | "keep_original" | "manual" | "auto" | "seed";

export function GlossaryView({ api, t, defaultTargetLang, onRefresh }: GlossaryViewProps): ReactNode {
  const [subTab, setSubTab] = useState<GlossarySubTab>("terms");
  const [targetLang, setTargetLang] = useState<string>(defaultTargetLang || "zh-CN");
  const [glossary, setGlossary] = useState<GlossaryListResponse | null>(null);
  const [packs, setPacks] = useState<PackSummary[]>([]);
  const [revisions, setRevisions] = useState<RevisionItem[]>([]);
  const [query, setQuery] = useState<string>("");
  const [filter, setFilter] = useState<TermFilter>("all");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [termForm, setTermForm] = useState<{ id?: number; en: string; translation: string; keepOriginal: boolean } | null>(null);
  const [importOpen, setImportOpen] = useState<boolean>(false);
  const [importText, setImportText] = useState<string>("");
  const [protectedText, setProtectedText] = useState<string>("");
  const [curateDraft, setCurateDraft] = useState<GlossaryCurateConfigView | null>(null);
  const [revForm, setRevForm] = useState<{ source: string; translation: string; domain: string } | null>(null);
  const [clearRevOpen, setClearRevOpen] = useState<boolean>(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<ExtBannerError | null>(null);

  const load = useCallback(async () => {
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
      setBanner(toBannerError(err, t));
    }
  }, [api, targetLang, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (glossary?.entries ?? [])
      .filter((e) => e.status !== "rejected")
      .filter((e) => {
        if (filter === "pending") return e.status === "pending";
        if (filter === "keep_original") return e.keep_original;
        if (filter === "manual" || filter === "auto" || filter === "seed") return e.source === filter;
        return true;
      })
      .filter((e) => !q || e.en.toLowerCase().includes(q) || (e.translation ?? "").toLowerCase().includes(q));
  }, [glossary?.entries, filter, query]);

  const saveTerm = async () => {
    if (!termForm || !termForm.en.trim()) return;
    setBusy("save-term");
    try {
      await api.glossarySave({
        id: termForm.id,
        en: termForm.en.trim(),
        target_lang: targetLang,
        translation: termForm.keepOriginal ? termForm.en.trim() : termForm.translation.trim(),
        keep_original: termForm.keepOriginal,
      });
      setTermForm(null);
      setBanner(toSuccessBanner(t("common.saved")));
      await load();
      await onRefresh();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const runBatch = async (action: "adopt" | "reject" | "delete") => {
    const ids = selectedIds.map((s) => Number(s)).filter((n) => Number.isFinite(n) && n > 0);
    if (ids.length === 0) return;
    setBusy(`batch:${action}`);
    try {
      const res = await api.glossaryBatch(action, ids);
      setSelectedIds([]);
      setBanner(toSuccessBanner(t("glossary.batchDone", { done: res.done, failed: (res.failed ?? []).length })));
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
    try {
      const entries = parseGlossaryImportText(importText);
      if (entries.length === 0) return;
      const res = await api.glossaryImport(targetLang, entries);
      setImportOpen(false);
      setImportText("");
      setBanner(toSuccessBanner(t("glossary.importDone", { count: res.imported ?? res.count ?? entries.length })));
      await load();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const saveProtected = async () => {
    setBusy("protected");
    try {
      await api.settingsSave({ protected_terms: splitNonEmptyLines(protectedText) });
      setBanner(toSuccessBanner(t("common.saved")));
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
    try {
      await api.glossaryCurateConfig({ ...curateDraft });
      setBanner(toSuccessBanner(t("common.saved")));
      await load();
    } catch (err) {
      setBanner(toBannerError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const saveRevision = async () => {
    if (!revForm || !revForm.source.trim() || !revForm.translation.trim()) return;
    setBusy("rev-save");
    try {
      await api.revisionSave({
        source: revForm.source.trim(),
        translation: revForm.translation.trim(),
        source_lang: "auto",
        target_lang: targetLang,
        domain: revForm.domain.trim() || undefined,
      });
      setRevForm(null);
      setBanner(toSuccessBanner(t("common.saved")));
      await load();
    } catch (err) {
      setBanner(toBannerError(err, t));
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
      setBanner(toSuccessBanner(t("common.copied")));
    }
  };

  return (
    <div className="ms-stack">
      <div className="ms-header">
        <div>
          <h2 className="ms-title">{t("glossary.title")}</h2>
          <p className="ms-subtitle">{t("glossary.subtitle")}</p>
        </div>
        <div className="ms-row">
          <ExtSelect
            label={t("translate.targetLang")}
            value={targetLang}
            options={[...TARGET_LANGUAGES]}
            onChange={setTargetLang}
          />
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
        </div>
      </div>

      <ExtBanner error={banner} onDismiss={() => setBanner(null)} dismissLabel={t("common.dismiss")} />

      {subTab === "terms" ? (
        <div className="ms-stack">
          <div className="ms-row-between">
            <div className="ms-row">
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
            </div>
            <div className="ms-row">
              <ExtButton icon="plus" variant="primary" onClick={() => setTermForm({ en: "", translation: "", keepOriginal: false })}>
                {t("glossary.addTerm")}
              </ExtButton>
              <ExtButton variant="secondary" onClick={() => setImportOpen((v) => !v)}>{t("glossary.importBtn")}</ExtButton>
              <ExtButton icon="copy" variant="ghost" onClick={() => void exportTermsJson()}>{t("glossary.exportBtn")}</ExtButton>
            </div>
          </div>

          {selectedIds.length > 0 ? (
            <div className="ms-row">
              <ExtButton variant="secondary" onClick={() => void runBatch("adopt")}>{t("glossary.batchAdopt")}</ExtButton>
              <ExtButton variant="secondary" onClick={() => void runBatch("reject")}>{t("glossary.batchReject")}</ExtButton>
              <ExtButton variant="danger" onClick={() => void runBatch("delete")}>{t("glossary.batchDelete")}</ExtButton>
            </div>
          ) : null}

          {termForm ? (
            <ExtQuoteCard title={t("glossary.addTerm")}>
              <div className="ms-stack">
                <div className="ms-row">
                  <div className="ms-field">
                    <span className="ms-field-label">{t("glossary.field.en")}</span>
                    <ExtTextArea rows={1} value={termForm.en} onChange={(e) => setTermForm({ ...termForm, en: e.target.value })} aria-label={t("glossary.field.en")} />
                  </div>
                  <div className="ms-field">
                    <span className="ms-field-label">{t("glossary.field.translation")}</span>
                    <ExtTextArea rows={1} value={termForm.translation} disabled={termForm.keepOriginal} onChange={(e) => setTermForm({ ...termForm, translation: e.target.value })} aria-label={t("glossary.field.translation")} />
                  </div>
                </div>
                <ExtDecisionCard
                  density="row"
                  title={t("glossary.field.keepOriginal")}
                  checked={termForm.keepOriginal}
                  onCheckedChange={(checked) => setTermForm({ ...termForm, keepOriginal: checked })}
                />
                <div className="ms-row">
                  <ExtButton variant="primary" busy={busy === "save-term"} onClick={() => void saveTerm()}>{t("common.save")}</ExtButton>
                  <ExtButton variant="ghost" onClick={() => setTermForm(null)}>{t("common.cancel")}</ExtButton>
                </div>
              </div>
            </ExtQuoteCard>
          ) : null}

          {importOpen ? (
            <ExtQuoteCard title={t("glossary.importTitle")}>
              <div className="ms-stack">
                <ExtTextArea rows={5} value={importText} onChange={(e) => setImportText(e.target.value)} placeholder={t("glossary.importPlaceholder")} aria-label={t("glossary.importTitle")} />
                <div className="ms-row">
                  <ExtButton variant="primary" busy={busy === "import"} onClick={() => void runImport()}>{t("glossary.importRun")}</ExtButton>
                  <ExtButton variant="ghost" onClick={() => setImportOpen(false)}>{t("common.cancel")}</ExtButton>
                </div>
              </div>
            </ExtQuoteCard>
          ) : null}

          <div className="ms-card">
            <div className="ms-table-wrap">
              <ExtDataTable<GlossaryEntryView>
                columns={[
                  { key: "en", header: t("glossary.field.en"), width: "28%", mono: true, render: (e) => e.en },
                  { key: "tr", header: t("glossary.field.translation"), width: "30%", render: (e) => e.keep_original ? e.en : e.translation },
                  { key: "src", header: t("overview.col.sourceKind"), width: "16%", render: (e) => e.source },
                  { key: "st", header: t("common.status"), width: "26%", render: (e) => <ExtStatusBadge tone={routeTone(e.status)} label={e.status} /> },
                ]}
                rows={filteredEntries}
                getRowId={(e) => String(e.id)}
                selectionMode="multi"
                selectedIds={selectedIds}
                onSelectionChange={setSelectedIds}
                empty={<ExtEmptyState summary={t("common.empty")} />}
                rowActions={(e) => (
                  <div className="ms-row">
                    {e.status === "pending" ? (
                      <>
                        <ExtButton variant="ghost" onClick={() => void api.glossaryAdopt(e.id).then(() => load()).then(() => onRefresh()).catch((err) => setBanner(toBannerError(err, t)))}>{t("glossary.adopt")}</ExtButton>
                        <ExtButton variant="ghost" onClick={() => void api.glossaryReject(e.id).then(() => load()).then(() => onRefresh()).catch((err) => setBanner(toBannerError(err, t)))}>{t("glossary.reject")}</ExtButton>
                      </>
                    ) : null}
                    <ExtButton variant="ghost" onClick={() => setTermForm({ id: e.id, en: e.en, translation: e.translation, keepOriginal: e.keep_original })}>{t("common.edit")}</ExtButton>
                    <ExtButton variant="danger" onClick={() => void api.glossaryDelete(e.id).then(() => load()).catch((err) => setBanner(toBannerError(err, t)))}>{t("common.delete")}</ExtButton>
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
              <ExtButton variant="secondary" busy={busy === "protected"} onClick={() => void saveProtected()}>{t("glossary.protectedSave")}</ExtButton>
            </div>
          </div>
        </div>
      ) : null}

      {subTab === "curate" && curateDraft ? (
        <div className="ms-stack">
          <div className="ms-card">
            <ExtDecisionCard
              density="row"
              title={t("glossary.curateEnabled")}
              checked={curateDraft.enabled}
              onCheckedChange={(checked) => setCurateDraft({ ...curateDraft, enabled: checked })}
            />
            <div className="ms-row">
              <div className="ms-field">
                <ExtSelect
                  label={t("glossary.curateFrequency")}
                  value={curateDraft.frequency}
                  options={[
                    { value: "daily", label: "daily" },
                    { value: "interval", label: "interval" },
                    { value: "manual", label: "manual" },
                  ]}
                  onChange={(next) => setCurateDraft({ ...curateDraft, frequency: next as GlossaryCurateConfigView["frequency"] })}
                />
              </div>
              <div className="ms-field">
                <span className="ms-field-label">{t("glossary.curateInterval")}</span>
                <ExtTextArea
                  rows={1}
                  value={String(curateDraft.interval_hours)}
                  onChange={(e) => {
                    const n = parsePositiveInt(e.target.value);
                    if (n !== null) setCurateDraft({ ...curateDraft, interval_hours: n });
                  }}
                  aria-label={t("glossary.curateInterval")}
                />
              </div>
              <div className="ms-field">
                <span className="ms-field-label">{t("glossary.curateDailyLimit")}</span>
                <ExtTextArea
                  rows={1}
                  value={String(curateDraft.daily_call_limit)}
                  onChange={(e) => {
                    const n = parsePositiveInt(e.target.value);
                    if (n !== null) setCurateDraft({ ...curateDraft, daily_call_limit: n });
                  }}
                  aria-label={t("glossary.curateDailyLimit")}
                />
              </div>
              <div className="ms-field">
                <ExtSelect
                  label={t("glossary.curateAutoAdopt")}
                  value={curateDraft.auto_adopt_mode}
                  options={[
                    { value: "auto", label: "auto" },
                    { value: "high_confidence", label: "high_confidence" },
                    { value: "all_pending", label: "all_pending" },
                  ]}
                  onChange={(next) => setCurateDraft({ ...curateDraft, auto_adopt_mode: next as GlossaryCurateConfigView["auto_adopt_mode"] })}
                />
              </div>
            </div>
            <div className="ms-row">
              <ExtButton variant="primary" busy={busy === "curate-save"} onClick={() => void saveCurate()}>{t("common.save")}</ExtButton>
              <ExtButton
                icon="play"
                variant="secondary"
                busy={busy === "curate-run"}
                onClick={() => {
                  setBusy("curate-run");
                  void api.glossaryCurateRun(targetLang)
                    .then(() => { setBanner(toSuccessBanner(t("glossary.curateStarted"))); return load(); })
                    .catch((err) => setBanner(toBannerError(err, t)))
                    .finally(() => setBusy(null));
                }}
              >
                {t("glossary.curateRunNow")}
              </ExtButton>
            </div>
          </div>

          <div className="ms-card">
            <h3 className="ms-section-title">{t("glossary.curateBatches")}</h3>
            <div className="ms-table-wrap">
              <ExtDataTable
                columns={[
                  { key: "id", header: "ID", width: "20%", mono: true, render: (b) => b.id },
                  { key: "status", header: t("common.status"), width: "18%", render: (b) => <ExtStatusBadge tone={routeTone(b.status)} label={b.status} /> },
                  { key: "counts", header: "Stats", width: "30%", mono: true, render: (b) => `+${b.added_count} / ~${b.updated_count} / ?${b.pending_count}` },
                  { key: "at", header: t("tasks.col.updated"), width: "32%", render: (b) => formatTimestamp(b.created_at) },
                ]}
                rows={glossary?.batches ?? []}
                getRowId={(b) => b.id}
                empty={<ExtEmptyState summary={t("common.empty")} />}
                rowActions={(b) =>
                  b.status === "done" ? (
                    <ExtButton
                      variant="ghost"
                      onClick={() =>
                        void api.glossaryUndoBatch(b.id)
                          .then(() => { setBanner(toSuccessBanner(t("glossary.curateUndone"))); return load(); })
                          .catch((err) => setBanner(toBannerError(err, t)))
                      }
                    >
                      {t("glossary.curateUndo")}
                    </ExtButton>
                  ) : null
                }
              />
            </div>
          </div>
        </div>
      ) : null}

      {subTab === "packs" ? (
        <div className="ms-stack">
          <div className="ms-note">{t("glossary.packNativeNote")}</div>
          <div className="ms-card">
            <div className="ms-table-wrap">
              <ExtDataTable
                columns={[
                  { key: "id", header: t("common.name"), width: "28%", mono: true, render: (p) => p.id },
                  { key: "lang", header: t("translate.targetLang"), width: "18%", render: (p) => `${p.source_lang} -> ${p.target_lang}` },
                  { key: "entries", header: t("cache.col.entries"), width: "16%", mono: true, render: (p) => String(p.entries) },
                  { key: "size", header: t("cache.col.bytes"), width: "18%", mono: true, render: (p) => formatBytes(p.raw_bytes) },
                  { key: "en", header: t("common.status"), width: "20%", render: (p) => <ExtStatusBadge tone={p.enabled ? "ok" : "neutral"} label={p.enabled ? t("common.enabled") : t("common.disabled")} /> },
                ]}
                rows={packs}
                getRowId={(p) => p.id}
                empty={<ExtEmptyState summary={t("common.empty")} />}
                rowActions={(p) => (
                  <div className="ms-row">
                    <ExtButton variant="ghost" onClick={() => void api.packConfigure({ id: p.id, enabled: !p.enabled }).then(() => load()).catch((err) => setBanner(toBannerError(err, t)))}>
                      {p.enabled ? t("glossary.packDisable") : t("glossary.packEnable")}
                    </ExtButton>
                    {p.previous ? (
                      <ExtButton variant="ghost" onClick={() => void api.packRollback(p.id).then(() => load()).catch((err) => setBanner(toBannerError(err, t)))}>
                        {t("glossary.packRollback")}
                      </ExtButton>
                    ) : null}
                    {p.staging ? (
                      <ExtButton variant="ghost" onClick={() => void api.packAbort(p.id).then(() => load()).catch((err) => setBanner(toBannerError(err, t)))}>
                        {t("glossary.packAbort")}
                      </ExtButton>
                    ) : null}
                    <ExtButton variant="danger" onClick={() => void api.packDelete(p.id).then(() => load()).catch((err) => setBanner(toBannerError(err, t)))}>
                      {t("glossary.packDelete")}
                    </ExtButton>
                  </div>
                )}
              />
            </div>
          </div>
        </div>
      ) : null}

      {subTab === "revisions" ? (
        <div className="ms-stack">
          <div className="ms-row">
            <ExtButton icon="plus" variant="primary" onClick={() => setRevForm({ source: "", translation: "", domain: "" })}>
              {t("glossary.revAdd")}
            </ExtButton>
            <ExtButton icon="trash" variant="danger" disabled={revisions.length === 0} onClick={() => setClearRevOpen(true)}>
              {t("glossary.revClearAll")}
            </ExtButton>
          </div>
          {revForm ? (
            <ExtQuoteCard title={t("glossary.revAdd")}>
              <div className="ms-stack">
                <div className="ms-field">
                  <span className="ms-field-label">{t("glossary.revSource")}</span>
                  <ExtTextArea rows={2} value={revForm.source} onChange={(e) => setRevForm({ ...revForm, source: e.target.value })} aria-label={t("glossary.revSource")} />
                </div>
                <div className="ms-field">
                  <span className="ms-field-label">{t("glossary.revTranslation")}</span>
                  <ExtTextArea rows={2} value={revForm.translation} onChange={(e) => setRevForm({ ...revForm, translation: e.target.value })} aria-label={t("glossary.revTranslation")} />
                </div>
                <div className="ms-field">
                  <span className="ms-field-label">{t("glossary.revDomain")}</span>
                  <ExtTextArea rows={1} value={revForm.domain} onChange={(e) => setRevForm({ ...revForm, domain: e.target.value })} aria-label={t("glossary.revDomain")} />
                </div>
                <div className="ms-row">
                  <ExtButton variant="primary" busy={busy === "rev-save"} onClick={() => void saveRevision()}>{t("common.save")}</ExtButton>
                  <ExtButton variant="ghost" onClick={() => setRevForm(null)}>{t("common.cancel")}</ExtButton>
                </div>
              </div>
            </ExtQuoteCard>
          ) : null}
          <div className="ms-card">
            <div className="ms-table-wrap">
              <ExtDataTable
                columns={[
                  { key: "src", header: t("glossary.revSource"), width: "36%", render: (r) => r.source },
                  { key: "tr", header: t("glossary.revTranslation"), width: "38%", render: (r) => r.translation },
                  { key: "dom", header: t("glossary.revDomain"), width: "26%", mono: true, render: (r) => r.domain || t("common.none") },
                ]}
                rows={revisions}
                getRowId={(r) => r.key}
                empty={<ExtEmptyState summary={t("common.empty")} />}
                rowActions={(r) => (
                  <ExtButton variant="danger" onClick={() => void api.revisionDelete({ key: r.key }).then(() => load()).catch((err) => setBanner(toBannerError(err, t)))}>
                    {t("common.delete")}
                  </ExtButton>
                )}
              />
            </div>
          </div>
        </div>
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
