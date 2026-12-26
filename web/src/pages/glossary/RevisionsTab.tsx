import { useState } from "preact/hooks";
import {
  Button,
  Dialog,
  IconTrash,
  TextInput,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import { api } from "../../api";
import { DangerConfirm } from "../../ui/danger-confirm";
import { DataTable, type Column } from "../../ui/data-table";
import { Menu, type MenuItem } from "../../ui/overlays";
import { EmptyState, Section, Tag } from "../../ui/primitives";
import {
  buildRevisionPayload,
  formatRevisionDomainLabel,
  validateRevisionInput,
  type RevisionItem,
} from "./glossary-page-view";

export function RevisionsTab({
  revisions,
  totalCount,
  targetLang,
  uiLang,
  addOpen,
  onAddOpenChange,
  onReloadRevisions,
  onRefreshStatus,
}: {
  revisions: readonly RevisionItem[];
  totalCount: number;
  targetLang: string;
  uiLang: UiLang;
  addOpen: boolean;
  onAddOpenChange: (open: boolean) => void;
  onReloadRevisions: () => Promise<void>;
  onRefreshStatus: () => Promise<void>;
}) {
  const en = uiLang === "en";
  const store = useFeedbackStore();
  const [source, setSource] = useState("");
  const [translation, setTranslation] = useState("");
  const [domain, setDomain] = useState("*");
  const [fieldError, setFieldError] = useState<{ source?: string; translation?: string }>({});
  const [singleDel, setSingleDel] = useState<RevisionItem | null>(null);
  const [clearAllOpen, setClearAllOpen] = useState(false);

  const resetDialog = () => {
    setSource("");
    setTranslation("");
    setDomain("*");
    setFieldError({});
    onAddOpenChange(false);
  };

  const handleSave = () => {
    const errs = validateRevisionInput({ source, translation }, en);
    if (errs.source || errs.translation) {
      setFieldError(errs);
      return;
    }
    setFieldError({});
    return runTracked({ key: "glossary:save-rev", scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/revisions", buildRevisionPayload({ source, translation, domain }, targetLang));
      resetDialog();
      await Promise.all([onReloadRevisions(), onRefreshStatus()]);
      toast(en ? "Revision saved." : "已保存人工修订。", "success", { dedupeKey: "glossary:action" });
    });
  };

  const confirmDeleteSingle = async () => {
    if (!singleDel) return;
    const target = singleDel;
    await runTracked(
      { key: `glossary:rev-del:${target.key}`, scope: "glossary", lang: uiLang },
      async () => {
        await api("/api/v1/revisions/delete", { key: target.key });
        setSingleDel(null);
        await Promise.all([onReloadRevisions(), onRefreshStatus()]);
        toast(en ? "Revision deleted." : "已删除人工修订。", "info", { dedupeKey: "glossary:action" });
      },
    );
  };

  const confirmClearAll = async () => {
    await runTracked({ key: "glossary:rev-clear", scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/revisions/delete", { clear: true });
      setClearAllOpen(false);
      await Promise.all([onReloadRevisions(), onRefreshStatus()]);
      toast(en ? "All revisions cleared." : "已清空全部人工修订。", "info", {
        dedupeKey: "glossary:action",
      });
    });
  };

  const columns: Column<RevisionItem>[] = [
    {
      key: "pair",
      header: en ? "Source → Translation" : "原文 → 译文",
      priority: "primary",
      render: (r) => (
        <div class="glp-rev-pair">
          <span class="glp-rev-source">{r.source}</span>
          <span class="ui-muted" aria-hidden="true">→</span>
          <strong class="glp-rev-target">{r.translation}</strong>
        </div>
      ),
    },
    {
      key: "domain",
      header: en ? "Website" : "适用网站",
      width: "180px",
      priority: "secondary",
      render: (r) => (
        <span class="ui-muted ui-truncate" title={r.domain || "*"}>
          {formatRevisionDomainLabel(r.domain, en)}
        </span>
      ),
    },
    {
      key: "version",
      header: en ? "Version" : "版本",
      width: "84px",
      align: "end",
      priority: "secondary",
      render: (r) => <Tag tone="muted">v{r.revision}</Tag>,
    },
  ];

  const rowMenu = (r: RevisionItem): MenuItem[] => [
    {
      key: "delete",
      label: en ? "Delete" : "删除",
      icon: <IconTrash size={14} />,
      danger: true,
      onSelect: () => setSingleDel(r),
    },
  ];

  const sectionMenu: MenuItem[] = [
    {
      key: "clear-all",
      label: en ? `Clear all (${totalCount})` : `清空全部（${totalCount}）`,
      icon: <IconTrash size={14} />,
      danger: true,
      disabled: totalCount <= 0 || store.isBusy("glossary:rev-clear"),
      onSelect: () => setClearAllOpen(true),
    },
  ];

  return (
    <div class="glp-tab-stack">
      <Section
        title={en ? "User revisions" : "人工修订"}
        description={
          en
            ? `Highest priority override. ${totalCount} revision(s) total.`
            : `最高优先级覆盖译文。共 ${totalCount} 条。`
        }
        actions={totalCount > 0 ? <Menu label={en ? "More revision actions" : "更多修订操作"} items={sectionMenu} /> : undefined}
        flush
      >
        <DataTable
          label={en ? "User revisions" : "人工修订"}
          rows={revisions}
          rowKey={(r) => r.key}
          columns={columns}
          rowMenu={rowMenu}
          fixedLayout
          pageSize={25}
          wrapClassName="glp-table-wrap"
          search={{
            placeholder: en ? "Search source or translation" : "搜索原文或译文",
            match: (r, needle) =>
              r.source.toLowerCase().includes(needle) ||
              r.translation.toLowerCase().includes(needle),
          }}
          empty={
            <EmptyState
              compact
              title={en ? "No revisions yet" : "还没有人工修订"}
              action={
                <Button size="sm" variant="secondary" onClick={() => onAddOpenChange(true)}>
                  {en ? "Add revision" : "新增修订"}
                </Button>
              }
            >
              {en
                ? 'Revisions saved from "Fix this translation" in the browser extension appear here.'
                : "网页里右键「修正此译文」保存的修订会显示在这里"}
            </EmptyState>
          }
        />
      </Section>

      <Dialog
        open={addOpen}
        title={en ? "Add revision" : "新增修订"}
        dirty={Boolean(source.trim() || translation.trim() || (domain.trim() && domain.trim() !== "*"))}
        lang={uiLang}
        onClose={resetDialog}
      >
        {(requestCancel) => (
          <div class="glp-dialog-body">
            <TextInput
              label={en ? "Source text" : "原文"}
              value={source}
              error={fieldError.source}
              onValueInput={(v) => {
                setSource(v);
                if (fieldError.source && v.trim()) {
                  setFieldError((prev) => ({ ...prev, source: undefined }));
                }
              }}
            />
            <TextInput
              label={en ? "Preferred translation" : "固定译文"}
              value={translation}
              error={fieldError.translation}
              onValueInput={(v) => {
                setTranslation(v);
                if (fieldError.translation && v.trim()) {
                  setFieldError((prev) => ({ ...prev, translation: undefined }));
                }
              }}
            />
            <TextInput
              label={en ? "Website scope (* for all websites)" : "适用网站（* 表示所有网站）"}
              value={domain}
              placeholder="* / https://example.com"
              onValueInput={setDomain}
            />
            <div class="glp-dialog-actions">
              <Button size="sm" variant="ghost" onClick={requestCancel}>
                {en ? "Cancel" : "取消"}
              </Button>
              <Button
                size="sm"
                variant="primary"
                busy={store.isBusy("glossary:save-rev")}
                onClick={() => void handleSave()}
              >
                {en ? "Save" : "保存"}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <DangerConfirm
        open={singleDel !== null}
        level="single"
        title={en ? "Delete revision?" : "删除人工修订？"}
        confirmLabel={en ? "Delete" : "删除"}
        target={singleDel ? `${singleDel.source} → ${singleDel.translation}` : undefined}
        recoverable={false}
        busy={singleDel ? store.isBusy(`glossary:rev-del:${singleDel.key}`) : false}
        lang={uiLang}
        onConfirm={() => void confirmDeleteSingle()}
        onCancel={() => setSingleDel(null)}
      />

      <DangerConfirm
        open={clearAllOpen}
        level="bulk"
        title={en ? "Clear all revisions?" : "清空全部人工修订？"}
        confirmLabel={en ? "Clear all" : "清空全部"}
        count={totalCount}
        recoverable={false}
        busy={store.isBusy("glossary:rev-clear")}
        lang={uiLang}
        onConfirm={() => void confirmClearAll()}
        onCancel={() => setClearAllOpen(false)}
      />
    </div>
  );
}
