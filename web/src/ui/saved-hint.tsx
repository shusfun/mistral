import type { JSX } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import { normalizeUiLang } from "@shared/design-system/errors";
import { IconCheck } from "@shared/design-system/icons";

export function useSavedHint(): [token: number, markSaved: () => void] {
  const [token, setToken] = useState(0);
  const markSaved = useCallback(() => setToken((prev) => prev + 1), []);
  return [token, markSaved];
}

export function SavedHint({
  token,
  lang,
  durationMs = 2000,
}: {
  token: number;
  lang?: string | null;
  durationMs?: number;
}): JSX.Element | null {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (token <= 0) {
      setVisible(false);
      return;
    }
    setVisible(true);
    const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 2000;
    const timer = setTimeout(() => setVisible(false), ms);
    return () => clearTimeout(timer);
  }, [token, durationMs]);

  if (!visible) return null;

  const en = normalizeUiLang(lang) === "en";
  return (
    <span class="ui-saved-hint" role="status" aria-live="polite">
      <IconCheck size={14} />
      <span>{en ? "Saved" : "已保存"}</span>
    </span>
  );
}
