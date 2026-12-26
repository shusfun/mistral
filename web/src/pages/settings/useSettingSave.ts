import { useCallback, useState } from "preact/hooks";
import { resolveError, type UiLang } from "@shared/design-system";
import { useSavedHint } from "../../ui/saved-hint";

export interface FieldSaveController {
  hintToken: number;
  error: string | undefined;
  saving: boolean;
  clearError: () => void;
  run: (fn: () => Promise<void>, onRollback?: () => void) => Promise<boolean>;
}

/** 单个设置项的即改即存状态：自带 SavedHint、就近错误与回滚回调，不弹 toast。 */
export function useFieldSave(uiLang: UiLang): FieldSaveController {
  const [hintToken, markSaved] = useSavedHint();
  const [error, setError] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);

  const clearError = useCallback(() => setError(undefined), []);

  const run = useCallback(
    async (fn: () => Promise<void>, onRollback?: () => void): Promise<boolean> => {
      setError(undefined);
      setSaving(true);
      try {
        await fn();
        markSaved();
        return true;
      } catch (err) {
        onRollback?.();
        const resolved = resolveError(err, uiLang);
        setError(resolved.message);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [markSaved, uiLang],
  );

  return { hintToken, error, saving, clearError, run };
}
