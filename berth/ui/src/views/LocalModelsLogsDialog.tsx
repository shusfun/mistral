import { useMemo, type ReactNode } from "react";
import { ExtButton, ExtEmptyState, ExtLogView, ExtOverlayDialog } from "@berth/ui-sdk";
import { parseLogLines } from "../helpers";
import type { TranslateFn } from "../i18n";

export interface LocalModelsLogsDialogProps {
  readonly t: TranslateFn;
  readonly logsPanel: { readonly id: string; readonly text: string } | null;
  readonly onClose: () => void;
}

export function LocalModelsLogsDialog({
  t,
  logsPanel,
  onClose,
}: LocalModelsLogsDialogProps): ReactNode {
  const title = logsPanel ? t("local.logsTitle", { id: logsPanel.id }) : "";
  const entries = useMemo(() => {
    if (!logsPanel?.text) return [];
    const rawLines = logsPanel.text.split(/\r?\n/).filter(Boolean);
    return parseLogLines(rawLines);
  }, [logsPanel?.text]);

  return (
    <ExtOverlayDialog
      open={logsPanel !== null}
      label={title}
      title={title}
      width="lg"
      onCancel={onClose}
      footer={
        <ExtButton variant="secondary" onClick={onClose}>
          {t("common.close")}
        </ExtButton>
      }
    >
      <ExtLogView
        lines={entries}
        mode="compact"
        showToolbar
        ariaLabel={title}
        empty={<ExtEmptyState summary={t("common.empty")} />}
      />
    </ExtOverlayDialog>
  );
}
