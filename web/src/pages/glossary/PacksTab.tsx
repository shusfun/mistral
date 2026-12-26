import { useState } from "preact/hooks";
import {
  Button,
  Dialog,
  FilePickerButton,
  IconRefresh,
  IconTrash,
  Switch,
  formatBytes,
  formatCount,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import { api } from "../../api";
import type { PackSummary } from "../../types";
import { DangerConfirm } from "../../ui/danger-confirm";
import { DataTable, type Column } from "../../ui/data-table";
import { FaultBanner } from "../../ui/fault-banner";
import type { MenuItem } from "../../ui/overlays";
import { EmptyState, Section, Tag } from "../../ui/primitives";
import { SavedHint, useSavedHint } from "../../ui/saved-hint";
import { isPackFileName } from "./glossary-page-view";

export function PacksTab({
  packs,
  uiLang,
  importOpen,
  onImportOpenChange,
  onTriggerImport,
  onRefreshStatus,
}: {
  packs: readonly PackSummary[];
  uiLang: UiLang;
  importOpen: boolean;
  onImportOpenChange: (open: boolean) => void;
  onTriggerImport: () => void;
  onRefreshStatus: () => Promise<void>;
}) {
  const en = uiLang === "en";
  const store = useFeedbackStore();
  const [savedToken, markSaved] = useSavedHint();
  const [packFile, setPackFile] = useState<File | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PackSummary | null>(null);

  const resetImport = () => {
    setPackFile(null);
    setImportError(null);
    onImportOpenChange(false);
  };

  const handleImportSubmit = async () => {
    if (!packFile) {
      setImportError(en ? "Choose a .jsonl or .gz file first." : "请先选择 .jsonl 或 .gz 词库包文件。");
      return;
    }
    if (!isPackFileName(packFile.name)) {
      setImportError(en ? "Only .jsonl and .gz files are supported." : "仅支持 .jsonl 或 .gz 格式。");
      return;
    }
    setImportError(null);
    await runTracked({ key: "glossary:import-pack", scope: "glossary", lang: uiLang }, async () => {
      const resp = await fetch(
        `/api/v1/packs/import?source=${encodeURIComponent(packFile.name)}`,
        {
          method: "POST",
          headers: { "X-Mistral-UI": "1" },
          body: packFile,
        },
      );
      const json = (await resp.json().catch(() => ({}))) as {
        manifest?: { id?: string; version?: number };
        error?: { code?: string };
      };
      if (!resp.ok) {
        throw new Error(json?.error?.code || "INVALID_PACK");
      }
      resetImport();
      await onRefreshStatus();
      toast(
        en
          ? `Imported pack ${json.manifest?.id} v${json.manifest?.version}.`
          : `已导入词库包 ${json.manifest?.id} v${json.manifest?.version}。`,
        "success",
        { dedupeKey: "glossary:action" },
      );
    }).catch((err) => {
      setImportError(
        err instanceof Error ? err.message : en ? "Import failed." : "导入失败，请检查文件格式。",
      );
    });
  };

  const handleTogglePack = (p: PackSummary, enabled: boolean) =>
    runTracked({ key: `glossary:pack-cfg:${p.id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/packs/configure", { id: p.id, enabled });
      await onRefreshStatus();
      markSaved();
    });

  const handleRollback = (p: PackSummary) =>
    runTracked({ key: `glossary:pack-rb:${p.id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/packs/rollback", { id: p.id });
      await onRefreshStatus();
      toast(
        en ? `Rolled back ${p.id} to v${p.previous}.` : `已将「${p.id}」回滚到上一版 v${p.previous}。`,
        "info",
        { dedupeKey: "glossary:action" },
      );
    });

  const handleAbortStaging = (p: PackSummary) =>
    runTracked({ key: `glossary:pack-abort:${p.id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/packs/abort", { id: p.id });
      await onRefreshStatus();
      toast(en ? `Cancelled staging for ${p.id}.` : `已取消「${p.id}」的暂存版本。`, "info", {
        dedupeKey: "glossary:action",
      });
    });

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    const p = deleteTarget;
    await runTracked({ key: `glossary:pack-del:${p.id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/packs/delete", { id: p.id });
      setDeleteTarget(null);
      await onRefreshStatus();
      toast(en ? `Deleted pack ${p.id}.` : `已删除词库包「${p.id}」。`, "info", {
        dedupeKey: "glossary:action",
      });
    });
  };

  const columns: Column<PackSummary>[] = [
    {
      key: "name",
      header: en ? "Pack" : "名称",
      priority: "primary",
      render: (p) => (
        <div class="glp-pack-name">
          <strong>{p.id}</strong>
          <Tag tone="muted">v{p.active}</Tag>
          {p.staging ? <Tag tone="accent">{en ? `staging v${p.staging}` : `暂存 v${p.staging}`}</Tag> : null}
        </div>
      ),
    },
    {
      key: "lang",
      header: en ? "Languages" : "语言",
      width: "148px",
      priority: "secondary",
      render: (p) => (
        <span class="ui-muted">
          {p.source_lang} → {p.target_lang}
        </span>
      ),
    },
    {
      key: "domain",
      header: en ? "Domain" : "领域",
      width: "120px",
      priority: "secondary",
      render: (p) => <span class="ui-muted ui-truncate">{p.domain || (en ? "Unknown" : "未知")}</span>,
    },
    {
      key: "size",
      header: en ? "Entries · Size" : "条数与大小",
      width: "160px",
      priority: "secondary",
      render: (p) => (
        <span class="ui-num ui-muted">
          {en
            ? `${formatCount(p.entries, uiLang)} · ${formatBytes(p.raw_bytes, uiLang)}`
            : `${formatCount(p.entries, uiLang)} 条 · ${formatBytes(p.raw_bytes, uiLang)}`}
        </span>
      ),
    },
    {
      key: "enabled",
      header: en ? "Enabled" : "启用",
      align: "end",
      width: "80px",
      render: (p) => (
        <Switch
          checked={p.enabled}
          disabled={store.isBusy(`glossary:pack-cfg:${p.id}`)}
          onChange={(next) => void handleTogglePack(p, next)}
        />
      ),
    },
  ];

  const rowMenu = (p: PackSummary): MenuItem[] => {
    const items: MenuItem[] = [];
    if (p.previous) {
      items.push({
        key: "rollback",
        label: en ? `Rollback to v${p.previous}` : `回滚到上一版（v${p.previous}）`,
        icon: <IconRefresh size={14} />,
        disabled: store.isBusy(`glossary:pack-rb:${p.id}`),
        onSelect: () => void handleRollback(p),
      });
    }
    if (p.staging) {
      items.push({
        key: "abort",
        label: en ? "Cancel staging" : "取消暂存",
        disabled: store.isBusy(`glossary:pack-abort:${p.id}`),
        onSelect: () => void handleAbortStaging(p),
      });
    }
    items.push({
      key: "delete",
      label: en ? "Delete" : "删除",
      icon: <IconTrash size={14} />,
      danger: true,
      disabled: store.isBusy(`glossary:pack-del:${p.id}`),
      onSelect: () => setDeleteTarget(p),
    });
    return items;
  };

  return (
    <div class="glp-tab-stack">
      <Section
        title={en ? "Offline dictionary packs" : "离线词库包"}
        description={
          en
            ? `Imported ${packs.length} pack(s).`
            : `已导入 ${packs.length} 个词库包。`
        }
        actions={<SavedHint token={savedToken} lang={uiLang} />}
        flush
      >
        <DataTable
          label={en ? "Offline dictionary packs" : "离线词库包"}
          rows={packs}
          rowKey={(p) => p.id}
          columns={columns}
          rowMenu={rowMenu}
          fixedLayout
          wrapClassName="glp-table-wrap"
          empty={
            <EmptyState
              compact
              title={en ? "No dictionary packs imported" : "尚未导入离线词库包"}
              action={
                <Button size="sm" variant="secondary" onClick={onTriggerImport}>
                  {en ? "Import pack" : "导入词库包"}
                </Button>
              }
            >
              {en ? (
                <>
                  <span>
                    Dictionary packs are prebuilt offline translation tables (.jsonl or .gz). Hits
                    return directly without calling a model.
                  </span>
                  <br />
                  <span>Priority: Revisions › Offline packs › Glossary › Model translation.</span>
                </>
              ) : (
                <>
                  <span>
                    词库包是别人整理好的离线译法表（.jsonl 或 .gz），命中时直接返回，不调用模型。
                  </span>
                  <br />
                  <span>优先级：人工修订 › 离线词库包 › 术语表 › 模型翻译。</span>
                </>
              )}
            </EmptyState>
          }
        />
      </Section>

      <Dialog
        open={importOpen}
        title={en ? "Import dictionary pack" : "导入词库包"}
        dirty={Boolean(packFile)}
        lang={uiLang}
        onClose={resetImport}
      >
        {(requestCancel) => (
          <div class="glp-dialog-body">
            <FilePickerButton
              file={packFile}
              onSelect={(f) => {
                setPackFile(f);
                setImportError(null);
              }}
              accept=".jsonl,.gz"
              label={en ? "Dictionary pack file (.jsonl / .gz)" : "词库包文件（.jsonl / .gz）"}
              en={en}
            />
            {importError ? <FaultBanner reason={importError} tone="fault" lang={uiLang} /> : null}
            <div class="glp-dialog-actions">
              <Button size="sm" variant="ghost" onClick={requestCancel}>
                {en ? "Cancel" : "取消"}
              </Button>
              <Button
                size="sm"
                variant="primary"
                busy={store.isBusy("glossary:import-pack")}
                onClick={() => void handleImportSubmit()}
              >
                {en ? "Import" : "导入"}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <DangerConfirm
        open={deleteTarget !== null}
        level="single"
        title={en ? "Delete dictionary pack?" : "删除词库包？"}
        confirmLabel={en ? "Delete" : "删除"}
        target={deleteTarget?.id}
        footprint={deleteTarget ? formatBytes(deleteTarget.raw_bytes, uiLang) : undefined}
        recoverable={false}
        busy={deleteTarget ? store.isBusy(`glossary:pack-del:${deleteTarget.id}`) : false}
        lang={uiLang}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
