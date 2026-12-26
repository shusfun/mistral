import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { resolveError, type UiLang } from "@shared/design-system";
import { api } from "../../api";
import {
  isCurateConfigEqual,
  validateGlossaryCurateConfig,
  type CurateSaveStatus,
  type GlossaryCurateConfigView,
} from "../../glossary-view";
import { useSavedHint } from "../../ui/saved-hint";

export const DEFAULT_CURATE_CFG: GlossaryCurateConfigView = {
  enabled: true,
  channel_id: "",
  model: "",
  frequency: "daily",
  interval_hours: 24,
  schedule_mode: "idle",
  window_start: "02:00",
  window_end: "06:00",
  daily_call_limit: 20,
  auto_adopt_mode: "auto",
};

export function useCurateConfig({
  uiLang,
  active,
  inCurateTab,
}: {
  uiLang: UiLang;
  active: boolean;
  inCurateTab: boolean;
}) {
  const en = uiLang === "en";
  const [curateCfg, setCurateCfg] = useState<GlossaryCurateConfigView>(DEFAULT_CURATE_CFG);
  const [saveStatus, setSaveStatus] = useState<CurateSaveStatus>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedToken, markSaved] = useSavedHint();

  const mountedRef = useRef(true);
  const cfgRef = useRef<GlossaryCurateConfigView>(DEFAULT_CURATE_CFG);
  const savedRef = useRef<GlossaryCurateConfigView>(DEFAULT_CURATE_CFG);
  const savingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const seqRef = useRef(0);
  const prevActiveRef = useRef(active);
  const prevTabRef = useRef(inCurateTab);

  const isDirty = useCallback(
    () => timerRef.current !== undefined || !isCurateConfigEqual(cfgRef.current, savedRef.current),
    [],
  );

  const saveNow = useCallback(
    async (nextCfg: GlossaryCurateConfigView) => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
      const errField = validateGlossaryCurateConfig(nextCfg);
      if (errField) {
        if (mountedRef.current) {
          setSaveStatus("error");
          setSaveError(
            en
              ? "Invalid curation schedule or daily limit (0–500)."
              : "请检查时间窗（HH:MM）、间隔小时（1–168）和每日上限（0–500）。",
          );
        }
        return;
      }
      const seq = ++seqRef.current;
      savingRef.current = true;
      if (mountedRef.current) {
        setSaveStatus("saving");
        setSaveError(null);
      }
      try {
        await api("/api/v1/glossary/curate/config", nextCfg);
        if (seq === seqRef.current) {
          savedRef.current = nextCfg;
          if (mountedRef.current) {
            setSaveStatus("saved");
            setSaveError(null);
            markSaved();
          }
        }
      } catch (err) {
        if (seq === seqRef.current && mountedRef.current) {
          setSaveStatus("error");
          setSaveError(resolveError(err, uiLang).message);
        }
      } finally {
        if (seq === seqRef.current) {
          savingRef.current = false;
        }
      }
    },
    [en, uiLang, markSaved],
  );

  const updateCurateConfig = useCallback(
    (updater: (prev: GlossaryCurateConfigView) => GlossaryCurateConfigView, delayMs: number) => {
      const next = updater(cfgRef.current);
      cfgRef.current = next;
      setCurateCfg(next);
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
      if (delayMs <= 0) {
        void saveNow(next);
        return;
      }
      setSaveStatus("idle");
      setSaveError(null);
      timerRef.current = setTimeout(() => {
        timerRef.current = undefined;
        void saveNow(cfgRef.current);
      }, delayMs);
    },
    [saveNow],
  );

  const flushCurateSave = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
      if (!isCurateConfigEqual(cfgRef.current, savedRef.current)) {
        void saveNow(cfgRef.current);
      }
    }
  }, [saveNow]);

  const syncFromServer = useCallback(
    (serverCfg?: Partial<GlossaryCurateConfigView>) => {
      // 正在编辑或有待保存改动/请求飞行中时，不覆盖本地状态。
      if (isDirty() || savingRef.current) return;
      const merged = { ...DEFAULT_CURATE_CFG, ...(serverCfg || {}) };
      cfgRef.current = merged;
      savedRef.current = merged;
      setCurateCfg(merged);
    },
    [isDirty],
  );

  const retrySave = useCallback(() => {
    void saveNow(cfgRef.current);
  }, [saveNow]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      flushCurateSave();
      mountedRef.current = false;
    };
  }, [flushCurateSave]);

  useEffect(() => {
    if (prevActiveRef.current && !active) {
      flushCurateSave();
    }
    prevActiveRef.current = active;
  }, [active, flushCurateSave]);

  useEffect(() => {
    if (prevTabRef.current && !inCurateTab) {
      flushCurateSave();
    }
    prevTabRef.current = inCurateTab;
  }, [inCurateTab, flushCurateSave]);

  return {
    curateCfg,
    saveStatus,
    saveError,
    savedToken,
    updateCurateConfig,
    flushCurateSave,
    syncFromServer,
    retrySave,
  };
}
