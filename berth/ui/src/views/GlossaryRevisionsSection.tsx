import { useMemo, useState, type ReactNode } from "react";
import {
  ExtButton,
  ExtDataTable,
  ExtEmptyState,
  ExtFormDialog,
  ExtFormRow,
  ExtIconButton,
  ExtTextArea,
  ExtTextField,
  ExtToolbar,
  ExtToolbarSpacer,
  type ExtBannerError,
  type ExtDataTableSort,
} from "@berth/ui-sdk";
import type { TranslateFn } from "../i18n";
import type { RevisionItem } from "../types";

export interface RevisionDraft {
  source: string;
  translation: string;
  domain: string;
}

export interface GlossaryRevisionsSectionProps {
  readonly t: TranslateFn;
  readonly revisions: readonly RevisionItem[];
  readonly revForm: RevisionDraft | null;
  readonly busy: string | null;
  readonly error?: ExtBannerError | null;
  readonly onOpenForm: () => void;
  readonly onChangeForm: (next: RevisionDraft | null) => void;
  readonly onSave: () => void;
  readonly onDelete: (key: string) => void;
  readonly onRequestClearAll: () => void;
}

export function GlossaryRevisionsSection({
  t,
  revisions,
  revForm,
  busy,
  error = null,
  onOpenForm,
  onChangeForm,
  onSave,
  onDelete,
  onRequestClearAll,
}: GlossaryRevisionsSectionProps): ReactNode {
  const [sort, setSort] = useState<ExtDataTableSort>({ key: "src", dir: "asc" });

  const sortedRevisions = useMemo(() => {
    const dir = sort.dir === "desc" ? -1 : 1;
    return [...revisions].sort((a, b) => {
      switch (sort.key) {
        case "tr":
          return a.translation.localeCompare(b.translation) * dir;
        case "dom":
          return (a.domain || "").localeCompare(b.domain || "") * dir;
        default:
          return a.source.localeCompare(b.source) * dir;
      }
    });
  }, [revisions, sort]);

  return (
    <div className="ms-stack">
      <ExtToolbar ariaLabel={t("glossary.tab.revisions")}>
        <ExtButton icon="plus" variant="primary" onClick={onOpenForm}>
          {t("glossary.revAdd")}
        </ExtButton>
        <ExtToolbarSpacer />
        <ExtButton icon="trash" variant="danger" disabled={revisions.length === 0} onClick={onRequestClearAll}>
          {t("glossary.revClearAll")}
        </ExtButton>
      </ExtToolbar>

      <ExtFormDialog
        open={revForm !== null}
        title={t("glossary.revAdd")}
        submitLabel={t("common.save")}
        submitting={busy === "rev-save"}
        canSubmit={Boolean(revForm && revForm.source.trim().length > 0 && revForm.translation.trim().length > 0)}
        error={error}
        width="md"
        onClose={() => onChangeForm(null)}
        onSubmit={onSave}
      >
        {revForm ? (
          <div className="ms-stack-sm">
            <ExtFormRow layout="stack" label={t("glossary.revSource")} htmlFor="glossary-rev-source">
              <ExtTextArea
                id="glossary-rev-source"
                rows={2}
                value={revForm.source}
                onChange={(e) => onChangeForm({ ...revForm, source: e.target.value })}
                aria-label={t("glossary.revSource")}
              />
            </ExtFormRow>
            <ExtFormRow layout="stack" label={t("glossary.revTranslation")} htmlFor="glossary-rev-translation">
              <ExtTextArea
                id="glossary-rev-translation"
                rows={2}
                value={revForm.translation}
                onChange={(e) => onChangeForm({ ...revForm, translation: e.target.value })}
                aria-label={t("glossary.revTranslation")}
              />
            </ExtFormRow>
            <ExtFormRow label={t("glossary.revDomain")} htmlFor="glossary-rev-domain">
              <ExtTextField
                id="glossary-rev-domain"
                type="text"
                mono
                value={revForm.domain}
                onChange={(e) => onChangeForm({ ...revForm, domain: e.target.value })}
                aria-label={t("glossary.revDomain")}
              />
            </ExtFormRow>
          </div>
        ) : null}
      </ExtFormDialog>

      <div className="ms-card">
        <div className="ms-table-wrap">
          <ExtDataTable<RevisionItem>
            ariaLabel={t("glossary.tab.revisions")}
            columns={[
              {
                key: "src",
                header: t("glossary.revSource"),
                width: "minmax(0, 36fr)",
                sortValue: (r) => r.source,
                render: (r) => r.source,
              },
              {
                key: "tr",
                header: t("glossary.revTranslation"),
                width: "minmax(0, 38fr)",
                sortValue: (r) => r.translation,
                render: (r) => r.translation,
              },
              {
                key: "dom",
                header: t("glossary.revDomain"),
                width: "minmax(0, 26fr)",
                mono: true,
                sortValue: (r) => r.domain || "",
                render: (r) => r.domain || t("common.none"),
              },
            ]}
            rows={sortedRevisions}
            getRowId={(r) => r.key}
            sort={sort}
            onSortChange={setSort}
            hideHeaderWhenEmpty
            rowActionsReveal="hover"
            rowActionLayout="icon"
            empty={<ExtEmptyState summary={t("common.empty")} />}
            rowActions={(r) => (
              <ExtIconButton
                icon="trash"
                label={t("common.delete")}
                onClick={() => onDelete(r.key)}
              />
            )}
          />
        </div>
      </div>
    </div>
  );
}
