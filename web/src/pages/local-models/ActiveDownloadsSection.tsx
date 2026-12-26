import { Button, formatBytes, useFeedbackStore, type UiLang } from "@shared/design-system";
import type { OperationItem } from "../../types";
import { Meter, Section } from "../../ui/primitives";
import { humanizeModelName } from "../../model-names";
import {
  estimateDownloadEtaMs,
  formatDownloadEta,
} from "./models-view";

export function ActiveDownloadsSection({
  ops,
  samples,
  nowMs,
  uiLang,
  onCancel,
}: {
  ops: readonly OperationItem[];
  samples: Record<string, { startedAtMs: number; startBytes: number }>;
  nowMs: number;
  uiLang: UiLang;
  onCancel: (op: OperationItem) => void;
}) {
  const store = useFeedbackStore();
  const en = uiLang === "en";
  if (ops.length === 0) return null;

  return (
    <Section title={en ? "Downloading" : "下载中"}>
      <div class="lm-download-list">
        {ops.map((op) => {
          const title = op.asset_id
            ? humanizeModelName(op.asset_id, uiLang)
            : en
              ? "Local import"
              : "本地导入";
          const total = op.total > 0 ? op.total : 1;
          const progressText =
            op.total > 0
              ? `${formatBytes(op.progress, uiLang)} / ${formatBytes(op.total, uiLang)}`
              : en
                ? "Preparing…"
                : "准备中…";
          const etaMs = estimateDownloadEtaMs(op, {
            startedAtMs: samples[op.id]?.startedAtMs ?? nowMs,
            startBytes: samples[op.id]?.startBytes ?? 0,
            nowMs,
          });
          return (
            <div key={op.id} class="lm-download-item">
              <div class="lm-download-head">
                <div class="lm-cell-stack">
                  <strong class="lm-cell-title">{title}</strong>
                  <span class="lm-cell-sub">
                    {`${progressText} · ${formatDownloadEta(etaMs, uiLang)}`}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  busy={store.isBusy(`op:cancel:${op.id}`)}
                  onClick={() => onCancel(op)}
                >
                  {en ? "Cancel" : "取消"}
                </Button>
              </div>
              <Meter value={op.progress} max={total} label={title} />
            </div>
          );
        })}
      </div>
    </Section>
  );
}
