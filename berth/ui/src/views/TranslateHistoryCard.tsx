import type { ReactNode } from "react";
import { ExtButton, ExtEmptyState, ExtTagPill } from "@berth/ui-sdk";
import type { TranslateFn } from "../i18n";
import type { StreamSegmentItem } from "../translate/stream";

export interface TranslateHistoryEntry {
  readonly id: string;
  readonly source: string;
  readonly result: string;
  readonly targetLang: string;
  readonly model: string;
  readonly segments: readonly StreamSegmentItem[];
}

export interface TranslateHistoryCardProps {
  readonly t: TranslateFn;
  readonly history: readonly TranslateHistoryEntry[];
  readonly onClear: () => void;
  readonly onRestore: (entry: TranslateHistoryEntry) => void;
}

export function TranslateHistoryCard({
  t,
  history,
  onClear,
  onRestore,
}: TranslateHistoryCardProps): ReactNode {
  return (
    <div className="ms-card">
      <div className="ms-row-between">
        <h3 className="ms-section-title">{t("translate.historyTitle", { count: history.length })}</h3>
        {history.length > 0 ? (
          <ExtButton size="sm" variant="ghost" onClick={onClear}>
            {t("translate.clearHistory")}
          </ExtButton>
        ) : null}
      </div>
      {history.length === 0 ? (
        <ExtEmptyState summary={t("translate.historyEmpty")} />
      ) : (
        <div className="ms-stack-sm">
          {history.map((item) => (
            <div key={item.id} className="ms-segment-card">
              <div className="ms-row-between">
                <div className="ms-row">
                  <ExtTagPill label={item.targetLang} tone="info" />
                  <ExtTagPill label={item.model} tone="muted" />
                </div>
                <ExtButton size="sm" variant="ghost" onClick={() => onRestore(item)}>
                  {t("translate.restore")}
                </ExtButton>
              </div>
              <div className="ms-muted">{item.source.slice(0, 80)}</div>
              <div className="ms-segment-translation">{item.result.slice(0, 120)}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
