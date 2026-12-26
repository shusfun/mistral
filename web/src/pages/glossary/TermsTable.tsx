import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  IconCheck,
  IconTrash,
  TextInput,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import {
  formatGlossaryExamples,
  formatGlossarySourceLabel,
  resolveKeepOriginalToggleOff,
  type GlossaryEntryView,
} from "../../glossary-view";
import { DataTable, type BulkAction, type Column } from "../../ui/data-table";
import { IconEdit } from "../../ui/icons";
import type { MenuItem } from "../../ui/overlays";
import { EmptyState, Tag } from "../../ui/primitives";
import { StatusText } from "../../ui/status-text";
import { formatGlossaryStatusText, sortGlossaryRows } from "./glossary-page-view";

export function TermsTable({
  entries,
  uiLang,
  onSaveInline,
  onToggleKeep,
  onAdopt,
  onReject,
  onDeleteSingle,
  onBulkAdopt,
  onBulkReject,
  onBulkDelete,
  onAddTerm,
  onOpenImport,
}: {
  entries: readonly GlossaryEntryView[];
  uiLang: UiLang;
  onSaveInline: (entry: GlossaryEntryView, translation: string, keepOriginal: boolean) => Promise<void>;
  onToggleKeep: (entry: GlossaryEntryView, keep: boolean) => Promise<void>;
  onAdopt: (id: number) => Promise<void>;
  onReject: (id: number) => Promise<void>;
  onDeleteSingle: (entry: GlossaryEntryView) => void;
  onBulkAdopt: (ids: number[]) => Promise<void>;
  onBulkReject: (ids: number[]) => Promise<void>;
  onBulkDelete: (ids: number[]) => void;
  onAddTerm: () => void;
  onOpenImport: () => void;
}) {
  const en = uiLang === "en";
  const store = useFeedbackStore();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editingText, setEditingText] = useState("");
  const [editingDisableKeepId, setEditingDisableKeepId] = useState<number | null>(null);
  const inlineWrapRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusIdRef = useRef<number | null>(null);

  const sortedRows = useMemo(() => sortGlossaryRows(entries), [entries]);

  useEffect(() => {
    if (editingId !== null && pendingFocusIdRef.current === editingId) {
      pendingFocusIdRef.current = null;
      inlineWrapRef.current?.querySelector<HTMLInputElement>("input")?.focus();
    }
  }, [editingId]);

  const startInlineEdit = (entry: GlossaryEntryView, disableKeep = false) => {
    pendingFocusIdRef.current = entry.id;
    setEditingDisableKeepId(disableKeep ? entry.id : null);
    setEditingId(entry.id);
    setEditingText(disableKeep ? "" : entry.translation || "");
  };

  const cancelInlineEdit = () => {
    setEditingId(null);
    setEditingText("");
    setEditingDisableKeepId(null);
  };

  const submitInlineEdit = async (entry: GlossaryEntryView) => {
    const nextKeep = editingDisableKeepId === entry.id ? false : entry.keep_original;
    const nextTrans = editingText.trim();
    if (!nextKeep && !nextTrans) return;
    await onSaveInline(entry, nextKeep ? "" : nextTrans, nextKeep);
    cancelInlineEdit();
  };

  const handleToggleKeepFromMenu = (entry: GlossaryEntryView) => {
    const nextKeep = !entry.keep_original;
    if (!nextKeep && resolveKeepOriginalToggleOff(entry).enterInlineEdit) {
      startInlineEdit(entry, true);
      return;
    }
    void onToggleKeep(entry, nextKeep);
  };

  const toIds = (keys: string[]) => keys.map((k) => Number(k)).filter((n) => Number.isFinite(n) && n > 0);

  const bulkActions: BulkAction[] = [
    {
      key: "adopt",
      label: en ? "Adopt" : "采纳",
      onRun: (keys) => {
        const ids = toIds(keys);
        if (ids.length === 0) return;
        void onBulkAdopt(ids).then(() => setSelected(new Set()));
      },
    },
    {
      key: "reject",
      label: en ? "Reject" : "驳回",
      onRun: (keys) => {
        const ids = toIds(keys);
        if (ids.length === 0) return;
        void onBulkReject(ids).then(() => setSelected(new Set()));
      },
    },
    {
      key: "delete",
      label: en ? "Delete" : "删除",
      danger: true,
      onRun: (keys) => {
        const ids = toIds(keys);
        if (ids.length === 0) return;
        onBulkDelete(ids);
      },
    },
  ];

  const columns: Column<GlossaryEntryView>[] = [
    {
      key: "en",
      header: en ? "Term" : "英文",
      priority: "primary",
      render: (e) => {
        const exampleText = e.status === "pending" ? formatGlossaryExamples(e.examples) : "";
        return (
          <div class="glp-term-cell">
            <strong class="glp-term-name ui-truncate" title={e.en}>
              {e.en}
            </strong>
            {exampleText ? (
              <span class="hint glp-example" title={exampleText}>
                {exampleText}
              </span>
            ) : null}
          </div>
        );
      },
    },
    {
      key: "translation",
      header: en ? "Translation" : "译为",
      width: "210px",
      priority: "primary",
      render: (e) => {
        const isEditing = editingId === e.id;
        const disablingKeep = editingDisableKeepId === e.id;
        if (e.keep_original && !(isEditing && disablingKeep)) {
          return <Tag>{en ? "Keep original" : "保留原文"}</Tag>;
        }
        if (isEditing) {
          return (
            <div
              ref={inlineWrapRef}
              class="glp-inline-edit"
              onKeyDown={(ev) => {
                if (ev.key === "Enter") {
                  ev.preventDefault();
                  void submitInlineEdit(e);
                } else if (ev.key === "Escape") {
                  ev.preventDefault();
                  cancelInlineEdit();
                }
              }}
            >
              <TextInput
                value={editingText}
                placeholder={
                  disablingKeep
                    ? en
                      ? "Enter translation"
                      : "输入译名后保存"
                    : undefined
                }
                aria-label={en ? `Edit ${e.en}` : `编辑 ${e.en}`}
                onValueInput={setEditingText}
              />
              <div class="glp-inline-edit-actions">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!editingText.trim()}
                  busy={store.isBusy(`glossary:save:${e.id}`)}
                  onClick={() => void submitInlineEdit(e)}
                >
                  {en ? "Save" : "保存"}
                </Button>
                <Button size="sm" variant="ghost" onClick={cancelInlineEdit}>
                  {en ? "Cancel" : "取消"}
                </Button>
              </div>
            </div>
          );
        }
        return (
          <Button
            size="sm"
            variant="ghost"
            class="glp-translation-btn"
            title={e.translation ? `${e.translation} (${en ? "click to edit" : "点击编辑"})` : undefined}
            onClick={() => startInlineEdit(e)}
          >
            <span class="ui-truncate">{e.translation || "—"}</span>
          </Button>
        );
      },
    },
    {
      key: "source",
      header: en ? "Source" : "来源",
      width: "84px",
      priority: "secondary",
      render: (e) => <span class="ui-muted">{formatGlossarySourceLabel(e.source, en)}</span>,
    },
    {
      key: "status",
      header: en ? "Status" : "状态",
      width: "152px",
      priority: "secondary",
      render: (e) => {
        const st = formatGlossaryStatusText(e, en);
        return <StatusText state={st.state} label={st.label} lang={uiLang} />;
      },
    },
    {
      key: "actions",
      header: en ? "Actions" : "操作",
      align: "end",
      width: "144px",
      render: (e) =>
        e.status === "pending" ? (
          <div class="glp-row-actions">
            <Button
              size="sm"
              variant="secondary"
              busy={store.isBusy(`glossary:adopt:${e.id}`)}
              onClick={() => void onAdopt(e.id)}
            >
              {en ? "Adopt" : "采纳"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              busy={store.isBusy(`glossary:reject:${e.id}`)}
              onClick={() => void onReject(e.id)}
            >
              {en ? "Reject" : "驳回"}
            </Button>
          </div>
        ) : null,
    },
  ];

  const rowMenu = (e: GlossaryEntryView): MenuItem[] => [
    {
      key: "edit",
      label: en ? "Edit translation" : "编辑译名",
      icon: <IconEdit size={14} />,
      onSelect: () => startInlineEdit(e, e.keep_original && !(e.translation || "").trim()),
    },
    {
      key: "keep",
      label: e.keep_original
        ? en
          ? "Translate instead"
          : "取消保留原文"
        : en
          ? "Keep original"
          : "改为保留原文",
      icon: <IconCheck size={14} />,
      onSelect: () => handleToggleKeepFromMenu(e),
    },
    {
      key: "delete",
      label: en ? "Delete" : "删除",
      icon: <IconTrash size={14} />,
      danger: true,
      onSelect: () => onDeleteSingle(e),
    },
  ];

  return (
    <DataTable
      label={en ? "Glossary entries" : "术语表"}
      rows={sortedRows}
      rowKey={(e) => String(e.id)}
      columns={columns}
      pageSize={25}
      selectable
      selected={selected}
      onSelectedChange={setSelected}
      bulkActions={bulkActions}
      rowMenu={rowMenu}
      fixedLayout
      wrapClassName="glp-table-wrap"
      rowClassName={(e) => (e.status === "pending" ? "glp-row-pending" : undefined)}
      search={{
        placeholder: en ? "Search term or translation" : "搜索英文或译名",
        match: (e, needle) =>
          e.en.toLowerCase().includes(needle) ||
          (e.translation || "").toLowerCase().includes(needle),
      }}
      filters={[
        { key: "pending", label: en ? "Pending" : "待确认", test: (e) => e.status === "pending" },
        { key: "keep_original", label: en ? "Keep original" : "保留原文", test: (e) => e.keep_original },
        { key: "manual", label: en ? "Manual" : "手动", test: (e) => e.source === "manual" },
        { key: "auto", label: en ? "Auto" : "自动", test: (e) => e.source === "auto" },
      ]}
      empty={
        <EmptyState
          compact
          title={en ? "No glossary terms yet" : "还没有术语条目"}
          action={
            <div class="glp-empty-actions">
              <Button size="sm" variant="primary" onClick={onAddTerm}>
                {en ? "Add term" : "新增术语"}
              </Button>
              <Button size="sm" variant="secondary" onClick={onOpenImport}>
                {en ? "Import CSV / JSON" : "导入 CSV / JSON"}
              </Button>
            </div>
          }
        >
          {en
            ? "Add terms manually, import CSV/JSON or seed lines, or run curation."
            : "可以手动新增术语、导入 CSV/JSON 或种子词条，或在「自动整理」中运行提取。"}
        </EmptyState>
      }
    />
  );
}
