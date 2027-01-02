import type { ReactNode } from "react";
import { ExtButton, ExtDataTable, ExtEmptyState, ExtQuoteCard, ExtTextArea } from "@berth/ui-sdk";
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
  onOpenForm,
  onChangeForm,
  onSave,
  onDelete,
  onRequestClearAll,
}: GlossaryRevisionsSectionProps): ReactNode {
  return (
    <div className="ms-stack">
      <div className="ms-row">
        <ExtButton icon="plus" variant="primary" onClick={onOpenForm}>
          {t("glossary.revAdd")}
        </ExtButton>
        <ExtButton icon="trash" variant="danger" disabled={revisions.length === 0} onClick={onRequestClearAll}>
          {t("glossary.revClearAll")}
        </ExtButton>
      </div>
      {revForm ? (
        <ExtQuoteCard title={t("glossary.revAdd")}>
          <div className="ms-stack">
            <div className="ms-field">
              <span className="ms-field-label">{t("glossary.revSource")}</span>
              <ExtTextArea
                rows={2}
                value={revForm.source}
                onChange={(e) => onChangeForm({ ...revForm, source: e.target.value })}
                aria-label={t("glossary.revSource")}
              />
            </div>
            <div className="ms-field">
              <span className="ms-field-label">{t("glossary.revTranslation")}</span>
              <ExtTextArea
                rows={2}
                value={revForm.translation}
                onChange={(e) => onChangeForm({ ...revForm, translation: e.target.value })}
                aria-label={t("glossary.revTranslation")}
              />
            </div>
            <div className="ms-field">
              <span className="ms-field-label">{t("glossary.revDomain")}</span>
              <ExtTextArea
                rows={1}
                value={revForm.domain}
                onChange={(e) => onChangeForm({ ...revForm, domain: e.target.value })}
                aria-label={t("glossary.revDomain")}
              />
            </div>
            <div className="ms-row">
              <ExtButton variant="primary" busy={busy === "rev-save"} onClick={onSave}>
                {t("common.save")}
              </ExtButton>
              <ExtButton variant="ghost" onClick={() => onChangeForm(null)}>
                {t("common.cancel")}
              </ExtButton>
            </div>
          </div>
        </ExtQuoteCard>
      ) : null}
      <div className="ms-card">
        <div className="ms-table-wrap">
          <ExtDataTable
            columns={[
              { key: "src", header: t("glossary.revSource"), width: "minmax(0, 36fr)", render: (r) => r.source },
              { key: "tr", header: t("glossary.revTranslation"), width: "minmax(0, 38fr)", render: (r) => r.translation },
              { key: "dom", header: t("glossary.revDomain"), width: "minmax(0, 26fr)", mono: true, render: (r) => r.domain || t("common.none") },
            ]}
            rows={[...revisions]}
            getRowId={(r) => r.key}
            empty={<ExtEmptyState summary={t("common.empty")} />}
            rowActions={(r) => (
              <ExtButton variant="danger" onClick={() => onDelete(r.key)}>
                {t("common.delete")}
              </ExtButton>
            )}
          />
        </div>
      </div>
    </div>
  );
}
