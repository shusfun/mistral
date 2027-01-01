import type { ReactNode } from "react";
import { ExtButton, ExtDecisionCard, ExtEmptyState } from "@berth/ui-sdk";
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
          <ExtButton variant="ghost" onClick={onClear}>
            {t("translate.clearHistory")}
          </ExtButton>
        ) : null}
      </div>
      {history.length === 0 ? (
        <ExtEmptyState summary={t("translate.historyEmpty")} />
      ) : (
        <div className="ms-stack-sm">
          {history.map((item) => (
            <ExtDecisionCard
              key={item.id}
              density="row"
              title={item.source.slice(0, 80)}
              summary={item.result.slice(0, 120)}
              metric={`${item.targetLang} · ${item.model}`}
              actions={
                <ExtButton variant="ghost" onClick={() => onRestore(item)}>
                  {t("translate.restore")}
                </ExtButton>
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}
