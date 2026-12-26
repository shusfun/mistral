import { useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  Dialog,
  IconCheck,
  IconTrash,
  Switch,
  TextInput,
  confirmAction,
  feedbackStore,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import { api } from "../../api";
import {
  buildGlossaryImportPayload,
  type GlossaryEntryView,
  type GlossaryListResponse,
} from "../../glossary-view";
import { formatOperationKind } from "../../operation-labels";
import type { GlossaryBatchResult, OperationItem } from "../../types";
import { OperationProgress } from "../../components/OperationProgress";
import { DangerConfirm } from "../../ui/danger-confirm";
import { Menu, type MenuItem } from "../../ui/overlays";
import { Section, Skeleton } from "../../ui/primitives";
import { ProtectedTermsSection } from "./ProtectedTermsSection";
import { TermsImportDialog, TermsSeedImportDialog } from "./TermsImportDialog";
import { TermsTable } from "./TermsTable";
import {
  countVisibleGlossaryRows,
  formatGlossaryExportCsv,
  formatGlossaryExportJson,
  parseSelectedIds,
  targetLangLabel,
} from "./glossary-page-view";

function downloadTextFile(content: string, filename: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function TermsTab({
  targetLang,
  resp,
  loading,
  curateOp,
  uiLang,
  addOpen,
  onAddOpenChange,
  onReload,
  onRefreshStatus,
}: {
  targetLang: string;
  resp: GlossaryListResponse | null;
  loading: boolean;
  curateOp?: OperationItem;
  uiLang: UiLang;
  addOpen: boolean;
  onAddOpenChange: (open: boolean) => void;
  onReload: () => Promise<void>;
  onRefreshStatus: () => Promise<void>;
}) {
  const en = uiLang === "en";
  const store = useFeedbackStore();
  const [importOpen, setImportOpen] = useState(false);
  const [seedOpen, setSeedOpen] = useState(false);
  const [newEN, setNewEN] = useState("");
  const [newTrans, setNewTrans] = useState("");
  const [newKeep, setNewKeep] = useState(false);
  const [addError, setAddError] = useState<{ en?: string; translation?: string }>({});

  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const preserveSelectedRef = useRef<Set<string> | null>(null);
  const [singleDel, setSingleDel] = useState<GlossaryEntryView | null>(null);
  const [bulkDelIds, setBulkDelIds] = useState<number[] | null>(null);
  const [rejectAllOpen, setRejectAllOpen] = useState(false);

  const entries = resp?.entries || [];
  const stats = useMemo(() => countVisibleGlossaryRows(entries), [entries]);
  const selectedIds = useMemo(() => parseSelectedIds(selected), [selected]);
  const langLabel = targetLangLabel(targetLang, uiLang);
  const limit = resp?.limit ?? 2000;
  const curateRunning = curateOp?.state === "running";

  const resetAdd = () => {
    setNewEN("");
    setNewTrans("");
    setNewKeep(false);
    setAddError({});
    onAddOpenChange(false);
  };

  const handleAddEntry = () => {
    const term = newEN.trim();
    const trans = newTrans.trim();
    if (!term || (!newKeep && !trans)) {
      setAddError({
        en: !term ? (en ? "English term is required." : "请填写英文术语。") : undefined,
        translation:
          !newKeep && !trans ? (en ? "Translation is required." : "请填写固定译名。") : undefined,
      });
      return;
    }
    setAddError({});
    return runTracked({ key: "glossary:add", scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/save", {
        en: term,
        target_lang: targetLang,
        translation: newKeep ? "" : trans,
        keep_original: newKeep,
        source: "manual",
        status: "active",
      });
      resetAdd();
      await Promise.all([onReload(), onRefreshStatus()]);
      toast(en ? "Term added." : "已添加术语。", "success", { dedupeKey: "glossary:action" });
    });
  };

  const handleSaveInline = (entry: GlossaryEntryView, translation: string, keepOriginal: boolean) =>
    runTracked({ key: `glossary:save:${entry.id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/save", {
        id: entry.id,
        en: entry.en,
        target_lang: entry.target_lang,
        translation,
        keep_original: keepOriginal,
        source: "manual",
        status: entry.status === "pending" ? "active" : entry.status,
      });
      await Promise.all([onReload(), onRefreshStatus()]);
      toast(en ? "Term updated." : "术语已更新。", "success", { dedupeKey: "glossary:action" });
    });

  const handleToggleKeep = (entry: GlossaryEntryView, keep: boolean) =>
    runTracked({ key: `glossary:keep:${entry.id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/save", {
        id: entry.id,
        en: entry.en,
        target_lang: entry.target_lang,
        translation: keep ? "" : entry.translation,
        keep_original: keep,
        source: "manual",
        status: entry.status,
      });
      await onReload();
    });

  const handleAdopt = (id: number) =>
    runTracked({ key: `glossary:adopt:${id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/adopt", { id });
      await Promise.all([onReload(), onRefreshStatus()]);
    });

  const handleReject = (id: number) =>
    runTracked({ key: `glossary:reject:${id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/reject", { id });
      await Promise.all([onReload(), onRefreshStatus()]);
    });

  const handleTableSelectedChange = (next: Set<string>) => {
    if (preserveSelectedRef.current !== null && next.size === 0) {
      const keep = preserveSelectedRef.current;
      preserveSelectedRef.current = null;
      setSelected(keep);
      return;
    }
    preserveSelectedRef.current = null;
    setSelected(next);
  };

  const runBatchAction = (action: "adopt" | "reject" | "delete", ids: number[], key: string) =>
    runTracked({ key, scope: "glossary", lang: uiLang }, async () => {
      const res = await api<GlossaryBatchResult>("/api/v1/glossary/batch", { ids, action });
      if (action === "delete") setBulkDelIds(null);
      const failed = res.failed ?? [];
      const keep = failed.length > 0 ? new Set(failed.map((f) => String(f.id))) : null;
      preserveSelectedRef.current = action === "delete" ? null : keep;
      setSelected(keep ?? new Set());
      await Promise.all([onReload(), onRefreshStatus()]);
      const verb = action === "adopt" ? (en ? "Adopted" : "已采纳") : action === "reject" ? (en ? "Rejected" : "已驳回") : (en ? "Deleted" : "已删除");
      const msg = failed.length > 0
        ? (en ? `${verb} ${res.done} term(s), ${failed.length} failed.` : `${verb} ${res.done} 条，${failed.length} 条失败。`)
        : (en ? `${verb} ${res.done} term(s).` : `${verb} ${res.done} 条术语。`);
      toast(msg, failed.length > 0 ? "error" : action === "adopt" ? "success" : "info", { dedupeKey: "glossary:action" });
    });

  const handleBulkAdopt = (ids: number[]) => runBatchAction("adopt", ids, "glossary:bulk-adopt");
  const handleBulkReject = (ids: number[]) => runBatchAction("reject", ids, "glossary:bulk-reject");

  const confirmDeleteSingle = async () => {
    if (!singleDel) return;
    const target = singleDel;
    await runTracked({ key: `glossary:del:${target.id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/delete", { id: target.id });
      setSingleDel(null);
      await Promise.all([onReload(), onRefreshStatus()]);
      toast(en ? "Term deleted." : "已删除术语。", "info", { dedupeKey: "glossary:action" });
    });
  };

  const confirmBulkDelete = async () => {
    if (!bulkDelIds || bulkDelIds.length === 0) return;
    await runBatchAction("delete", bulkDelIds, "glossary:bulk-del");
  };

  const handleAdoptAll = () =>
    runTracked({ key: "glossary:adopt-all", scope: "glossary", lang: uiLang }, async () => {
      const r = await api<{ adopted: number }>("/api/v1/glossary/adopt", {
        all: true,
        target_lang: targetLang,
      });
      await Promise.all([onReload(), onRefreshStatus()]);
      toast(
        en ? `Adopted ${r.adopted} pending term(s).` : `已采纳全部 ${r.adopted} 条待确认术语。`,
        "success",
        { dedupeKey: "glossary:action" },
      );
    });

  const confirmRejectAll = async () => {
    await runTracked({ key: "glossary:reject-all", scope: "glossary", lang: uiLang }, async () => {
      const r = await api<{ rejected: number }>("/api/v1/glossary/reject", {
        all: true,
        target_lang: targetLang,
      });
      setRejectAllOpen(false);
      await Promise.all([onReload(), onRefreshStatus()]);
      toast(
        en ? `Rejected ${r.rejected} pending term(s).` : `已驳回全部 ${r.rejected} 条待确认术语。`,
        "info",
        { dedupeKey: "glossary:action" },
      );
    });
  };

  const submitImportPayload = (payload: Record<string, unknown>) =>
    runTracked({ key: "glossary:import", scope: "glossary", lang: uiLang }, async () => {
      const res = await api<{ added: number; skipped_manual: number }>(
        "/api/v1/glossary/import",
        payload,
      );
      await Promise.all([onReload(), onRefreshStatus()]);
      toast(
        en
          ? `Imported ${res.added} term(s) for review.`
          : `已导入 ${res.added} 条待确认术语${res.skipped_manual ? `（跳过手动 ${res.skipped_manual} 条）` : ""}。`,
        "success",
        { dedupeKey: "glossary:action" },
      );
    });

  const handleReviewPending = () =>
    runTracked({ key: "glossary:review-pending", scope: "glossary", lang: uiLang }, async () => {
      feedbackStore.clearBanner("glossary");
      await api("/api/v1/glossary/curate/run", { mode: "review_pending" });
      await onRefreshStatus();
    });

  const handleAuditActive = async () => {
    if (stats.autoActive <= 0 || curateRunning) return;
    const ok = await confirmAction({
      title: en ? "AI clean active auto terms?" : "AI 清洗已生效术语？",
      message: en
        ? "Only AI-generated active terms will be reviewed. Manual terms stay unchanged."
        : "仅审核 AI 自动生成的已生效术语，不会改动手动词条，且支持撤销本批。",
      confirmLabel: en ? "Start cleanup" : "开始清洗",
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked({ key: "glossary:audit-active", scope: "glossary", lang: uiLang }, async () => {
      feedbackStore.clearBanner("glossary");
      await api("/api/v1/glossary/curate/run", { mode: "audit_active" });
      await onRefreshStatus();
    });
  };

  const handleExport = (kind: "json" | "csv") => {
    const content =
      kind === "json" ? formatGlossaryExportJson(entries) : formatGlossaryExportCsv(entries);
    downloadTextFile(
      content,
      `glossary-${targetLang}.${kind}`,
      kind === "json" ? "application/json" : "text/csv;charset=utf-8",
    );
    toast(en ? `Exported ${kind.toUpperCase()}.` : `已导出 ${kind.toUpperCase()}。`, "success");
  };

  const menuItems: MenuItem[] = [
    {
      key: "import-csv-json",
      label: en ? "Import CSV / JSON" : "导入 CSV / JSON",
      onSelect: () => setImportOpen(true),
    },
    {
      key: "export-json",
      label: en ? "Export JSON" : "导出 JSON",
      disabled: stats.total === 0,
      onSelect: () => handleExport("json"),
    },
    {
      key: "export-csv",
      label: en ? "Export CSV" : "导出 CSV",
      disabled: stats.total === 0,
      onSelect: () => handleExport("csv"),
    },
    {
      key: "import-seed",
      label: en ? "Import seed lines" : "按行导入词条",
      onSelect: () => setSeedOpen(true),
    },
    {
      key: "review-pending",
      label: en ? `AI review pending (${stats.pending})` : `AI 审核待确认（${stats.pending}）`,
      disabled: stats.pending <= 0 || curateRunning || store.isBusy("glossary:review-pending"),
      onSelect: () => void handleReviewPending(),
    },
    {
      key: "audit-active",
      label: en
        ? `AI clean auto-generated terms (${stats.autoActive})`
        : `AI 清洗自动生成的词条（${stats.autoActive}）`,
      disabled: stats.autoActive <= 0 || curateRunning || store.isBusy("glossary:audit-active"),
      onSelect: () => void handleAuditActive(),
    },
    {
      key: "adopt-all",
      label: en ? `Adopt all pending (${stats.pending})` : `采纳全部待确认（${stats.pending}）`,
      icon: <IconCheck size={14} />,
      disabled: stats.pending <= 0 || store.isBusy("glossary:adopt-all"),
      onSelect: () => void handleAdoptAll(),
    },
    ...(selectedIds.length > 0
      ? [
          {
            key: "delete-selected",
            label: en
              ? `Delete selected (${selectedIds.length})`
              : `删除已选 ${selectedIds.length} 项`,
            icon: <IconTrash size={14} />,
            danger: true,
            disabled: store.isBusy("glossary:bulk-del"),
            onSelect: () => setBulkDelIds(selectedIds),
          },
        ]
      : []),
    {
      key: "reject-all",
      label: en ? `Reject all pending (${stats.pending})` : `驳回全部待确认（${stats.pending}）`,
      danger: true,
      disabled: stats.pending <= 0 || store.isBusy("glossary:reject-all"),
      onSelect: () => setRejectAllOpen(true),
    },
  ];

  return (
    <div class="glp-tab-stack">
      {curateOp && curateRunning ? (
        <OperationProgress
          op={curateOp}
          kindLabel={formatOperationKind("glossary_curate", uiLang)}
          compact
          lang={uiLang}
          busyCancel={store.isBusy(`op:cancel:${curateOp.id}`)}
          onCancel={() =>
            void runTracked({ key: `op:cancel:${curateOp.id}`, scope: "glossary", lang: uiLang }, async () => {
              await api("/api/v1/tasks/cancel", { id: curateOp.id });
              await onRefreshStatus();
            })
          }
        />
      ) : null}

      <Section
        title={en ? "Terms" : "术语表"}
        description={
          en
            ? `${langLabel} · ${stats.total} terms (limit ${limit})`
            : `${langLabel} · 共 ${stats.total} 条（上限 ${limit}）`
        }
        actions={<Menu label={en ? "More glossary actions" : "更多术语操作"} items={menuItems} />}
        flush
      >
        {loading && !resp ? (
          <Skeleton rows={5} label={en ? "Loading glossary" : "正在加载术语表"} />
        ) : (
          <TermsTable
            entries={entries}
            uiLang={uiLang}
            selected={selected}
            onSelectedChange={handleTableSelectedChange}
            onSaveInline={handleSaveInline}
            onToggleKeep={handleToggleKeep}
            onAdopt={handleAdopt}
            onReject={handleReject}
            onDeleteSingle={(e) => setSingleDel(e)}
            onBulkAdopt={handleBulkAdopt}
            onBulkReject={handleBulkReject}
            onAddTerm={() => onAddOpenChange(true)}
            onOpenImport={() => setImportOpen(true)}
          />
        )}
      </Section>

      {/* 首屏请求返回前不渲染：否则 globalTerms 为 undefined 会闪出「没能读取」横幅。 */}
      {resp ? (
        <ProtectedTermsSection
          globalTerms={resp.protected_terms_global}
          limits={resp.protected_terms_limits}
          uiLang={uiLang}
          onReload={onReload}
        />
      ) : null}

      <Dialog
        open={addOpen}
        title={en ? "Add glossary term" : "新增术语"}
        dirty={Boolean(newEN.trim() || newTrans.trim())}
        lang={uiLang}
        onClose={resetAdd}
      >
        {(requestCancel) => (
          <div class="glp-dialog-body">
            <TextInput
              label={en ? "English term" : "英文术语"}
              value={newEN}
              placeholder="contract"
              error={addError.en}
              onValueInput={(v) => {
                setNewEN(v);
                if (addError.en && v.trim()) setAddError((p) => ({ ...p, en: undefined }));
              }}
            />
            <div class="glp-dialog-switch-row">
              <span>{en ? "Keep original" : "保留原文"}</span>
              <Switch checked={newKeep} onChange={setNewKeep} />
            </div>
            {!newKeep ? (
              <TextInput
                label={en ? "Translation" : "固定译名"}
                value={newTrans}
                placeholder="契约"
                error={addError.translation}
                onValueInput={(v) => {
                  setNewTrans(v);
                  if (addError.translation && v.trim()) {
                    setAddError((p) => ({ ...p, translation: undefined }));
                  }
                }}
              />
            ) : null}
            <div class="glp-dialog-actions">
              <Button size="sm" variant="ghost" onClick={requestCancel}>
                {en ? "Cancel" : "取消"}
              </Button>
              <Button
                size="sm"
                variant="primary"
                busy={store.isBusy("glossary:add")}
                onClick={() => void handleAddEntry()}
              >
                {en ? "Save" : "保存"}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <TermsImportDialog
        open={importOpen}
        targetLang={targetLang}
        uiLang={uiLang}
        onClose={() => setImportOpen(false)}
        onSubmitPayload={submitImportPayload}
      />

      <TermsSeedImportDialog
        open={seedOpen}
        uiLang={uiLang}
        onClose={() => setSeedOpen(false)}
        onSubmitSeed={(rawText) => submitImportPayload(buildGlossaryImportPayload(rawText, targetLang))}
      />

      <DangerConfirm
        open={singleDel !== null}
        level="single"
        title={en ? "Delete term?" : "删除术语？"}
        confirmLabel={en ? "Delete" : "删除"}
        target={singleDel?.en}
        recoverable={false}
        busy={singleDel ? store.isBusy(`glossary:del:${singleDel.id}`) : false}
        lang={uiLang}
        onConfirm={() => void confirmDeleteSingle()}
        onCancel={() => setSingleDel(null)}
      />

      <DangerConfirm
        open={bulkDelIds !== null}
        level="bulk"
        title={en ? "Delete selected terms?" : "删除所选术语？"}
        confirmLabel={en ? "Delete" : "删除"}
        count={bulkDelIds?.length ?? 0}
        recoverable={false}
        busy={store.isBusy("glossary:bulk-del")}
        lang={uiLang}
        onConfirm={() => void confirmBulkDelete()}
        onCancel={() => setBulkDelIds(null)}
      />

      <DangerConfirm
        open={rejectAllOpen}
        level="bulk"
        title={en ? "Reject all pending terms?" : "驳回全部待确认术语？"}
        confirmLabel={en ? "Reject all" : "驳回全部"}
        count={stats.pending}
        recoverable
        busy={store.isBusy("glossary:reject-all")}
        lang={uiLang}
        onConfirm={() => void confirmRejectAll()}
        onCancel={() => setRejectAllOpen(false)}
      />
    </div>
  );
}
