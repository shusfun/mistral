import type { ReactNode } from "react";
import {
  ExtFormDialog,
  ExtFormRow,
  ExtSelect,
  ExtTextField,
  type ExtBannerError,
} from "@berth/ui-sdk";
import type { TranslateFn } from "../i18n";

export interface ClientEditDraft {
  readonly id: string;
  readonly name: string;
  readonly policy: string;
}

export interface ConnectionClientDialogProps {
  readonly draft: ClientEditDraft | null;
  readonly t: TranslateFn;
  readonly submitting: boolean;
  readonly error: ExtBannerError | null;
  readonly onChange: (next: ClientEditDraft) => void;
  readonly onClose: () => void;
  readonly onSubmit: () => void;
}

export function ConnectionClientDialog({
  draft,
  t,
  submitting,
  error,
  onChange,
  onClose,
  onSubmit,
}: ConnectionClientDialogProps): ReactNode {
  return (
    <ExtFormDialog
      title={t("connection.clientDetail")}
      open={draft !== null}
      onClose={onClose}
      onSubmit={onSubmit}
      submitLabel={t("common.save")}
      submitting={submitting}
      error={error}
      width="sm"
    >
      {draft ? (
        <div className="ms-stack-sm">
          <ExtFormRow label={t("connection.clientRename")}>
            <ExtTextField
              type="text"
              value={draft.name}
              onChange={(e) => onChange({ ...draft, name: e.target.value })}
              aria-label={t("connection.clientRename")}
            />
          </ExtFormRow>
          <ExtFormRow label={t("connection.clientExpiry")}>
            <ExtSelect
              label={t("connection.clientExpiry")}
              value={draft.policy}
              options={[
                { value: "idle:30d", label: t("connection.expiry.idle30") },
                { value: "idle:90d", label: t("connection.expiry.idle90") },
                { value: "idle:180d", label: t("connection.expiry.idle180") },
                { value: "never", label: t("connection.expiry.never") },
              ]}
              onChange={(next) => onChange({ ...draft, policy: next })}
            />
          </ExtFormRow>
        </div>
      ) : null}
    </ExtFormDialog>
  );
}
