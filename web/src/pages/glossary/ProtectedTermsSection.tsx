import { useState } from "preact/hooks";
import {
  Button,
  IconClose,
  IconPlus,
  TextInput,
  runTracked,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import { api } from "../../api";
import {
  DEFAULT_PROTECTED_TERMS_LIMITS,
  nextProtectedTerms,
  type ProtectedTermsLimits,
} from "../../glossary-view";
import { FaultBanner } from "../../ui/fault-banner";
import { EmptyState, IconButton, Section, Tag } from "../../ui/primitives";
import { SavedHint, useSavedHint } from "../../ui/saved-hint";

export function ProtectedTermsSection({
  globalTerms,
  limits,
  uiLang,
  onReload,
}: {
  /** 必须来自 GET /api/v1/glossary 的 protected_terms_global，绝不传展示去重视图。 */
  globalTerms: readonly string[] | undefined;
  limits?: ProtectedTermsLimits;
  uiLang: UiLang;
  onReload: () => Promise<void>;
}) {
  const en = uiLang === "en";
  const store = useFeedbackStore();
  const [draft, setDraft] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedToken, markSaved] = useSavedHint();

  const resolvedLimits = limits ?? DEFAULT_PROTECTED_TERMS_LIMITS;
  const loaded = Array.isArray(globalTerms);
  const currentTerms = loaded ? globalTerms : [];
  const atLimit = currentTerms.length >= resolvedLimits.max_items;
  const busy = store.isBusy("glossary:protected-save");

  const persistList = async (terms: string[]): Promise<boolean> => {
    setSaveError(null);
    let ok = false;
    await runTracked(
      { key: "glossary:protected-save", scope: "glossary-protected", lang: uiLang },
      async () => {
        // 整表替换基底始终是 protected_terms_global，禁止用展示去重视图。
        await api("/api/v1/settings", { protected_terms: terms });
        await onReload();
        markSaved();
        ok = true;
      },
    ).catch((err) => {
      setSaveError(
        err instanceof Error
          ? err.message
          : en
            ? "Failed to save global keep-original terms."
            : "保存全局保留原文列表失败。",
      );
    });
    return ok;
  };

  const handleAdd = async () => {
    if (!loaded || busy) return;
    const res = nextProtectedTerms(currentTerms, { type: "add", term: draft }, resolvedLimits, en);
    if ("error" in res) {
      setFieldError(res.error);
      return;
    }
    setFieldError(null);
    const ok = await persistList(res.terms);
    if (ok) {
      setDraft("");
    }
  };

  const handleRemove = async (term: string) => {
    if (!loaded || busy) return;
    const res = nextProtectedTerms(currentTerms, { type: "remove", term }, resolvedLimits, en);
    if ("error" in res) {
      setSaveError(res.error);
      return;
    }
    setFieldError(null);
    await persistList(res.terms);
  };

  return (
    <Section
      title={en ? "Global keep-original terms" : "全局保留原文"}
      description={
        en
          ? `Applies to all target languages (case-sensitive). ${currentTerms.length} / ${resolvedLimits.max_items} terms · max ${resolvedLimits.max_bytes} bytes each.`
          : `对所有目标语言生效，区分大小写，原样保留不翻译。当前 ${currentTerms.length} / ${resolvedLimits.max_items} 个 · 单个不超过 ${resolvedLimits.max_bytes} 字节（约 ${Math.floor(resolvedLimits.max_bytes / 3)} 个汉字）。`
      }
      actions={<SavedHint token={savedToken} lang={uiLang} />}
    >
      <div class="glp-protected-body">
        <div class="glp-protected-input-row">
          <div
            class="glp-protected-input"
            onKeyDown={(ev) => {
              if (ev.key === "Enter") {
                ev.preventDefault();
                void handleAdd();
              }
            }}
          >
            <TextInput
              value={draft}
              disabled={!loaded || atLimit || busy}
              error={
                fieldError ??
                (atLimit
                  ? en
                    ? `Limit of ${resolvedLimits.max_items} terms reached.`
                    : `已达上限 ${resolvedLimits.max_items} 个`
                  : undefined)
              }
              placeholder={
                !loaded
                  ? en
                    ? "Unavailable until reloaded"
                    : "读取后可添加"
                  : en
                    ? "Type a term to keep original and press Enter"
                    : "输入要保留原文的词，回车添加"
              }
              aria-label={en ? "Add global keep-original term" : "添加全局保留原文词"}
              onValueInput={(v) => {
                setDraft(v);
                if (fieldError) setFieldError(null);
              }}
            />
          </div>
          <Button
            size="sm"
            variant="secondary"
            icon={<IconPlus size={14} />}
            disabled={!loaded || atLimit || busy || !draft.trim()}
            busy={busy}
            onClick={() => void handleAdd()}
          >
            {en ? "Add" : "添加"}
          </Button>
        </div>

        {saveError ? <FaultBanner reason={saveError} tone="fault" lang={uiLang} /> : null}

        {!loaded ? (
          <FaultBanner
            tone="attention"
            reason={
              en
                ? "Could not load the global keep-original list; editing is paused to avoid overwriting existing data."
                : "没能读取全局保留原文列表，暂时不能编辑（防止覆盖已有数据）"
            }
            action={{
              label: en ? "Reload" : "重新读取",
              onClick: () => void onReload(),
            }}
            lang={uiLang}
          />
        ) : currentTerms.length === 0 ? (
          <EmptyState compact title={en ? "No global keep-original terms" : "尚未添加全局保留原文"}>
            {en
              ? "Brand names or identifiers added here stay untranslated across every language."
              : "添加品牌名、产品名或内部术语后，在所有目标语言中都会原样保留。"}
          </EmptyState>
        ) : (
          <div class="glp-protected-tags">
            {currentTerms.map((term) => (
              <span key={term} class="glp-protected-tag">
                <Tag>{term}</Tag>
                <IconButton
                  label={en ? `Remove ${term}` : `移除 ${term}`}
                  icon={<IconClose size={12} />}
                  disabled={busy}
                  onClick={() => void handleRemove(term)}
                />
              </span>
            ))}
          </div>
        )}
      </div>
    </Section>
  );
}
