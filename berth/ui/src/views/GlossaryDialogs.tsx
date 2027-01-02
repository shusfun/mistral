import { useMemo, useRef, useState, type ReactNode } from "react";
import {
  ExtButton,
  ExtDataTable,
  ExtEmptyState,
  ExtFormDialog,
  ExtFormRow,
  ExtIconButton,
  ExtRelativeTime,
  ExtSelect,
  ExtSettingRow,
  ExtStatusBadge,
  ExtSwitch,
  ExtTextArea,
  ExtTextField,
  extMenuAnchor,
  type ExtBannerError,
  type ExtDataTableSort,
  type ExtMenuAnchorPoint,
} from "@berth/ui-sdk";
import { parsePositiveInt, routeTone, statusLabel } from "../helpers";
import type { TranslateFn } from "../i18n";
import type { GlossaryBatchView, GlossaryCurateConfigView } from "../types";

export interface TermFormDraft {
  id?: number;
  en: string;
  translation: string;
  keepOriginal: boolean;
}

export interface GlossaryTermDialogProps {
  readonly draft: TermFormDraft | null;
  readonly busy: boolean;
  readonly error: ExtBannerError | null;
  readonly t: TranslateFn;
  readonly onChange: (next: TermFormDraft) => void;
  readonly onSubmit: () => void;
  readonly onClose: () => void;
}

export function GlossaryTermDialog({
  draft,
  busy,
  error,
  t,
  onChange,
  onSubmit,
  onClose,
}: GlossaryTermDialogProps): ReactNode {
  const isEdit = draft?.id !== undefined;
  return (
    <ExtFormDialog
      open={draft !== null}
      title={isEdit ? t("common.edit") : t("glossary.addTerm")}
      submitLabel={t("common.save")}
      submitting={busy}
      canSubmit={Boolean(draft && draft.en.trim().length > 0)}
      error={error}
      width="md"
      onClose={onClose}
      onSubmit={onSubmit}
    >
      {draft ? (
        <div className="ms-stack-sm">
          <ExtFormRow label={t("glossary.field.en")} htmlFor="glossary-term-en">
            <ExtTextField
              id="glossary-term-en"
              type="text"
              mono
              required
              value={draft.en}
              onChange={(e) => onChange({ ...draft, en: e.target.value })}
              aria-label={t("glossary.field.en")}
            />
          </ExtFormRow>
          <ExtFormRow label={t("glossary.field.translation")} htmlFor="glossary-term-translation">
            <ExtTextField
              id="glossary-term-translation"
              type="text"
              value={draft.translation}
              disabled={draft.keepOriginal}
              onChange={(e) => onChange({ ...draft, translation: e.target.value })}
              aria-label={t("glossary.field.translation")}
            />
          </ExtFormRow>
          <ExtSettingRow
            title={t("glossary.field.keepOriginal")}
            hint={t("glossary.keepOriginalHint")}
          >
            <ExtSwitch
              checked={draft.keepOriginal}
              onChange={(checked) => onChange({ ...draft, keepOriginal: checked })}
              label={t("glossary.field.keepOriginal")}
            />
          </ExtSettingRow>
        </div>
      ) : null}
    </ExtFormDialog>
  );
}

export interface GlossaryImportDialogProps {
  readonly open: boolean;
  readonly value: string;
  readonly busy: boolean;
  readonly error: ExtBannerError | null;
  readonly t: TranslateFn;
  readonly onChange: (next: string) => void;
  readonly onSubmit: () => void;
  readonly onClose: () => void;
}

export function GlossaryImportDialog({
  open,
  value,
  busy,
  error,
  t,
  onChange,
  onSubmit,
  onClose,
}: GlossaryImportDialogProps): ReactNode {
  return (
    <ExtFormDialog
      open={open}
      title={t("glossary.importTitle")}
      submitLabel={t("glossary.importRun")}
      submitting={busy}
      canSubmit={value.trim().length > 0}
      error={error}
      width="lg"
      onClose={onClose}
      onSubmit={onSubmit}
    >
      <ExtFormRow layout="stack" label={t("glossary.importTitle")} htmlFor="glossary-import-text">
        <ExtTextArea
          id="glossary-import-text"
          rows={5}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t("glossary.importPlaceholder")}
          aria-label={t("glossary.importTitle")}
        />
      </ExtFormRow>
    </ExtFormDialog>
  );
}

export interface GlossaryRowMenuButtonProps {
  readonly label: string;
  readonly expanded: boolean;
  readonly onOpen: (anchor: ExtMenuAnchorPoint) => void;
}

export function GlossaryRowMenuButton({
  label,
  expanded,
  onOpen,
}: GlossaryRowMenuButtonProps): ReactNode {
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  return (
    <span ref={anchorRef} className="ms-field-inline">
      <ExtIconButton
        icon="more"
        label={label}
        hasPopup="menu"
        expanded={expanded}
        onClick={(event) => {
          event?.stopPropagation?.();
          const el = anchorRef.current;
          onOpen(el ? extMenuAnchor({ currentTarget: el }, "end") : { left: 0, top: 0, bottom: 0, align: "end" });
        }}
      />
    </span>
  );
}

function toIsoString(ts: number | undefined | null): string | undefined {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return undefined;
  const d = new Date(ts < 1e12 ? ts * 1000 : ts);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export interface GlossaryCurateSectionProps {
  readonly t: TranslateFn;
  readonly draft: GlossaryCurateConfigView;
  readonly batches: readonly GlossaryBatchView[];
  readonly busy: string | null;
  readonly onChangeDraft: (next: GlossaryCurateConfigView) => void;
  readonly onSave: () => void;
  readonly onRunNow: () => void;
  readonly onUndoBatch: (batchId: string) => void;
}

export function GlossaryCurateSection({
  t,
  draft,
  batches,
  busy,
  onChangeDraft,
  onSave,
  onRunNow,
  onUndoBatch,
}: GlossaryCurateSectionProps): ReactNode {
  const [sort, setSort] = useState<ExtDataTableSort>({ key: "at", dir: "desc" });

  const sortedBatches = useMemo(() => {
    const dir = sort.dir === "desc" ? -1 : 1;
    return [...batches].sort((a, b) => {
      switch (sort.key) {
        case "id":
          return a.id.localeCompare(b.id) * dir;
        case "status":
          return a.status.localeCompare(b.status) * dir;
        case "counts":
          return ((a.added_count + a.updated_count + a.pending_count) - (b.added_count + b.updated_count + b.pending_count)) * dir;
        default:
          return (a.created_at - b.created_at) * dir;
      }
    });
  }, [batches, sort]);

  return (
    <div className="ms-stack">
      <div className="ms-card">
        <ExtSettingRow
          title={t("glossary.curateEnabled")}
          hint={t("glossary.curateEnabledHint")}
        >
          <ExtSwitch
            checked={draft.enabled}
            onChange={(checked) => onChangeDraft({ ...draft, enabled: checked })}
            label={t("glossary.curateEnabled")}
          />
        </ExtSettingRow>
        <div className="ms-row">
          <div className="ms-field">
            <span className="ms-field-label">{t("glossary.curateFrequency")}</span>
            <ExtSelect
              label={t("glossary.curateFrequency")}
              value={draft.frequency}
              options={[
                { value: "daily", label: t("glossary.freq.daily") },
                { value: "interval", label: t("glossary.freq.interval") },
                { value: "manual", label: t("glossary.freq.manual") },
              ]}
              onChange={(next) => onChangeDraft({ ...draft, frequency: next })}
            />
          </div>
          <div className="ms-field">
            <span className="ms-field-label">{t("glossary.curateInterval")}</span>
            <ExtTextField
              type="number"
              min={1}
              inputMode="numeric"
              mono
              value={draft.interval_hours}
              onChange={(e) => {
                const n = parsePositiveInt(e.target.value);
                if (n !== null) onChangeDraft({ ...draft, interval_hours: n });
              }}
              aria-label={t("glossary.curateInterval")}
            />
          </div>
          <div className="ms-field">
            <span className="ms-field-label">{t("glossary.curateDailyLimit")}</span>
            <ExtTextField
              type="number"
              min={1}
              inputMode="numeric"
              mono
              value={draft.daily_call_limit}
              onChange={(e) => {
                const n = parsePositiveInt(e.target.value);
                if (n !== null) onChangeDraft({ ...draft, daily_call_limit: n });
              }}
              aria-label={t("glossary.curateDailyLimit")}
            />
          </div>
          <div className="ms-field">
            <span className="ms-field-label">{t("glossary.curateAutoAdopt")}</span>
            <ExtSelect
              label={t("glossary.curateAutoAdopt")}
              value={draft.auto_adopt_mode}
              options={[
                { value: "auto", label: t("glossary.adopt.auto") },
                { value: "high_confidence", label: t("glossary.adopt.highConfidence") },
                { value: "all_pending", label: t("glossary.adopt.allPending") },
              ]}
              onChange={(next) => onChangeDraft({ ...draft, auto_adopt_mode: next })}
            />
          </div>
        </div>
        <div className="ms-row">
          <ExtButton variant="primary" busy={busy === "curate-save"} onClick={onSave}>
            {t("common.save")}
          </ExtButton>
          <ExtButton icon="play" variant="secondary" busy={busy === "curate-run"} onClick={onRunNow}>
            {t("glossary.curateRunNow")}
          </ExtButton>
        </div>
      </div>

      <div className="ms-card">
        <h3 className="ms-section-title">{t("glossary.curateBatches")}</h3>
        <div className="ms-table-wrap">
          <ExtDataTable<GlossaryBatchView>
            ariaLabel={t("glossary.curateBatches")}
            columns={[
              {
                key: "id",
                header: t("glossary.col.batchId"),
                width: "minmax(0, 20fr)",
                mono: true,
                sortValue: (b) => b.id,
                render: (b) => b.id,
              },
              {
                key: "status",
                header: t("common.status"),
                width: "minmax(0, 18fr)",
                sortValue: (b) => b.status,
                render: (b) => <ExtStatusBadge tone={routeTone(b.status)} label={statusLabel(b.status, t)} />,
              },
              {
                key: "counts",
                header: t("glossary.col.batchStats"),
                width: "minmax(0, 30fr)",
                mono: true,
                sortValue: (b) => b.added_count + b.updated_count + b.pending_count,
                render: (b) => `+${b.added_count} / ~${b.updated_count} / ?${b.pending_count}`,
              },
              {
                key: "at",
                header: t("tasks.col.updated"),
                width: "minmax(0, 32fr)",
                sortValue: (b) => b.created_at,
                render: (b) => <ExtRelativeTime iso={toIsoString(b.created_at)} />,
              },
            ]}
            rows={sortedBatches}
            getRowId={(b) => b.id}
            sort={sort}
            onSortChange={setSort}
            hideHeaderWhenEmpty
            rowActionsReveal="hover"
            empty={<ExtEmptyState summary={t("common.empty")} />}
            rowActions={(b) =>
              b.status === "done" ? (
                <ExtButton size="sm" icon="restore" variant="ghost" onClick={() => onUndoBatch(b.id)}>
                  {t("glossary.curateUndo")}
                </ExtButton>
              ) : null
            }
          />
        </div>
      </div>
    </div>
  );
}
