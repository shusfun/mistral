// 缓存策略区：回退命中开关与缓存上限步进器均即改即存，并显示 SavedHint。
import { useEffect, useRef } from "preact/hooks";
import { NumberStepper, SettingGroup, SettingRow, Switch } from "@shared/design-system";
import { CACHE_BUDGET_MAX_MIB, CACHE_BUDGET_MIN_MIB } from "../../cache-view";
import { SavedHint } from "../../ui/saved-hint";

export function CachePolicySection({
  en,
  lang,
  fallback,
  fallbackError,
  fallbackSavedToken,
  onToggleFallback,
  budgetMiB,
  budgetError,
  budgetSavedToken,
  savingBudget,
  onBudgetDraftChange,
  onBudgetCommit,
}: {
  en: boolean;
  lang: string;
  fallback: boolean;
  fallbackError: string | null;
  fallbackSavedToken: number;
  onToggleFallback: (next: boolean) => void;
  budgetMiB: number;
  budgetError: string | null;
  budgetSavedToken: number;
  savingBudget: boolean;
  onBudgetDraftChange: (raw: string) => void;
  onBudgetCommit: (rawValue: number) => void;
}) {
  const stepperWrapRef = useRef<HTMLDivElement>(null);
  const latestBudgetRef = useRef(budgetMiB);
  const commitRef = useRef(onBudgetCommit);

  latestBudgetRef.current = budgetMiB;
  commitRef.current = onBudgetCommit;

  useEffect(() => {
    const el = stepperWrapRef.current;
    if (!el) return;
    const onFocusOut = (event: FocusEvent) => {
      const related = event.relatedTarget as Node | null;
      if (related && el.contains(related)) return;
      commitRef.current(latestBudgetRef.current);
    };
    el.addEventListener("focusout", onFocusOut);
    return () => el.removeEventListener("focusout", onFocusOut);
  }, []);

  return (
    <SettingGroup title={en ? "Policy" : "缓存策略"}>
      <SettingRow
        title={en ? "Reuse translations from other models" : "换模型时回退命中旧译文"}
        description={
          fallbackError ? (
            <span class="ui-field-note ch-inline-error" data-tone="error" role="alert">
              {fallbackError}
            </span>
          ) : en ? (
            "When nothing in the current channel has the text cached, use a translation any other model left for the same text. Turn off to only trust the current channel."
          ) : (
            "当前渠道都没缓存时，借用其它模型或渠道对同一原文留下的译文。关掉后只认当前渠道的缓存。"
          )
        }
      >
        <div class="ch-policy-control">
          <SavedHint token={fallbackSavedToken} lang={lang} />
          <Switch checked={fallback} onChange={onToggleFallback} />
        </div>
      </SettingRow>

      <SettingRow
        title={en ? "Cache limit" : "缓存上限"}
        description={
          budgetError ? (
            <span class="ui-field-note ch-inline-error" data-tone="error" role="alert">
              {budgetError}
            </span>
          ) : en ? (
            "Saves on blur or Enter. Past this size, the least recently used model translations are removed. Dictionaries and revisions never are."
          ) : (
            "失焦或回车自动保存。超过后先淘汰最久没用到的模型译文；词库和人工修订不会被淘汰。"
          )
        }
        controlWidth="wide"
      >
        <div class="ch-policy-control">
          <SavedHint token={budgetSavedToken} lang={lang} />
          <div
            ref={stepperWrapRef}
            class="ch-budget-stepper"
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitRef.current(latestBudgetRef.current);
              }
            }}
            onClick={(event) => {
              const target = event.target as HTMLElement | null;
              if (target?.closest("button.ds-tool")) {
                queueMicrotask(() => commitRef.current(latestBudgetRef.current));
              }
            }}
          >
            <NumberStepper
              en={en}
              name={en ? "Cache limit" : "缓存上限"}
              unit="MiB"
              min={CACHE_BUDGET_MIN_MIB}
              max={CACHE_BUDGET_MAX_MIB}
              step={32}
              disabled={savingBudget}
              value={Number.isNaN(budgetMiB) ? "" : budgetMiB}
              onValueInput={(raw) => {
                const trimmed = String(raw ?? "").trim();
                latestBudgetRef.current = trimmed === "" ? NaN : Number(trimmed);
                onBudgetDraftChange(raw);
              }}
            />
          </div>
        </div>
      </SettingRow>
    </SettingGroup>
  );
}
