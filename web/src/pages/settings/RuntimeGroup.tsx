import { useEffect, useState } from "preact/hooks";
import {
  NumberStepper,
  Select,
  SettingGroup,
  SettingRow,
  Switch,
} from "@shared/design-system";
import { api } from "../../api";
import { toUiLang, type ManagerLocale } from "../../i18n";
import type { StatusResponse } from "../../types";
import { SavedHint } from "../../ui/saved-hint";
import { Tag } from "../../ui/primitives";
import {
  buildMaxRunningOptions,
  parseIdleMinutesInput,
  shouldCommitSetting,
  type SettingsItemId,
} from "./model";
import { useFieldSave } from "./useSettingSave";

export function RuntimeGroup({
  data,
  locale,
  visibleItems,
  onRefresh,
  resetEpoch,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  visibleItems: ReadonlySet<SettingsItemId>;
  onRefresh: (trace?: string) => Promise<void>;
  resetEpoch: number;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const cfg = data.settings;

  const savedIdle = cfg.idle_minutes ?? 30;
  const savedMaxRunning = cfg.max_running_deployments ?? 0;

  const [idleRaw, setIdleRaw] = useState(String(savedIdle));
  const [maxRunning, setMaxRunning] = useState(savedMaxRunning);
  const [autoStart, setAutoStart] = useState(cfg.auto_start);

  const idleSave = useFieldSave(uiLang);
  const maxRunSave = useFieldSave(uiLang);
  const autoStartSave = useFieldSave(uiLang);

  useEffect(() => {
    setIdleRaw(String(savedIdle));
  }, [savedIdle, resetEpoch]);

  useEffect(() => {
    setMaxRunning(savedMaxRunning);
  }, [savedMaxRunning, resetEpoch]);

  useEffect(() => {
    setAutoStart(cfg.auto_start);
  }, [cfg.auto_start, resetEpoch]);

  const commitIdleMinutes = () => {
    const parsed = parseIdleMinutesInput(idleRaw);
    if (!parsed.ok) {
      setIdleRaw(String(savedIdle));
      idleSave.clearError();
      return;
    }
    if (!shouldCommitSetting(parsed.value, savedIdle)) {
      if (idleRaw !== String(savedIdle)) setIdleRaw(String(savedIdle));
      idleSave.clearError();
      return;
    }
    void idleSave.run(
      async () => {
        await api("/api/v1/settings", { idle_minutes: parsed.value });
        setIdleRaw(String(parsed.value));
        await onRefresh();
      },
      () => setIdleRaw(String(savedIdle)),
    );
  };

  const handleMaxRunning = (raw: string) => {
    const next = Number(raw);
    if (!Number.isInteger(next) || next < 0 || next > 32) return;
    const prev = maxRunning;
    if (!shouldCommitSetting(next, prev)) return;
    setMaxRunning(next);
    void maxRunSave.run(
      async () => {
        await api("/api/v1/settings", { max_running_deployments: next });
        await onRefresh();
      },
      () => setMaxRunning(prev),
    );
  };

  const handleAutoStart = (next: boolean) => {
    const prev = autoStart;
    if (!shouldCommitSetting(next, prev)) return;
    setAutoStart(next);
    void autoStartSave.run(
      async () => {
        await api("/api/v1/settings", { auto_start: next });
        await onRefresh();
      },
      () => setAutoStart(prev),
    );
  };

  const parsedIdle = parseIdleMinutesInput(idleRaw);
  const idleNeverStops = parsedIdle.ok && parsedIdle.value === 0;
  const maxRunningOptions = buildMaxRunningOptions(maxRunning, en);

  return (
    <SettingGroup title={en ? "Local runtime" : "本地模型运行"}>
      {visibleItems.has("idle_minutes") ? (
        <SettingRow
          title={en ? "Stop idle models after" : "空闲多久后自动停止"}
          error={idleSave.error}
        >
          <div class="st-row-control-wrap">
            <SavedHint token={idleSave.hintToken} lang={uiLang} />
            <div class="st-unit-stepper-wrap">
              <div
                class="st-unit-stepper"
                onFocusOut={(e) => {
                  const nextTarget = e.relatedTarget as Node | null;
                  if (nextTarget && e.currentTarget.contains(nextTarget)) return;
                  commitIdleMinutes();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitIdleMinutes();
                  }
                }}
              >
                <NumberStepper
                  en={en}
                  name={en ? "Idle auto-stop" : "空闲自动停止"}
                  unit={en ? "min" : "分钟"}
                  min={0}
                  max={1440}
                  value={idleRaw}
                  disabled={idleSave.saving}
                  onValueInput={(v) => {
                    setIdleRaw(v);
                    idleSave.clearError();
                  }}
                />
              </div>
              {idleNeverStops ? (
                <Tag tone="muted">{en ? "Keep loaded" : "不自动停止"}</Tag>
              ) : (
                <span class="st-side-note">
                  {en ? "Frees VRAM when stopped" : "停止后释放显存"}
                </span>
              )}
            </div>
          </div>
        </SettingRow>
      ) : null}

      {visibleItems.has("max_running_deployments") ? (
        <SettingRow
          title={en ? "Running deployments at most" : "同时运行的实例上限"}
          controlWidth="medium"
          error={maxRunSave.error}
        >
          <div class="st-row-control-wrap wide">
            <SavedHint token={maxRunSave.hintToken} lang={uiLang} />
            <Select
              value={String(maxRunning)}
              options={maxRunningOptions}
              disabled={maxRunSave.saving}
              onValueChange={handleMaxRunning}
            />
          </div>
        </SettingRow>
      ) : null}

      {visibleItems.has("auto_start") ? (
        <SettingRow
          title={en ? "Start the default model on demand" : "有请求时自动启动默认模型"}
          error={autoStartSave.error}
        >
          <div class="st-row-control-wrap">
            <SavedHint token={autoStartSave.hintToken} lang={uiLang} />
            <Switch
              checked={autoStart}
              disabled={autoStartSave.saving}
              onChange={handleAutoStart}
            />
          </div>
        </SettingRow>
      ) : null}
    </SettingGroup>
  );
}
