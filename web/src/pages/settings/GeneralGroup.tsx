import { useEffect, useState } from "preact/hooks";
import {
  SegmentedControl,
  SettingGroup,
  SettingRow,
  Switch,
  TextInput,
  applyTheme,
} from "@shared/design-system";
import { api, traceUiSave } from "../../api";
import type { ManagerLocale } from "../../i18n";
import { toUiLang } from "../../i18n";
import type { StatusResponse } from "../../types";
import { SavedHint } from "../../ui/saved-hint";
import { shouldCommitSetting, type SettingsItemId } from "./model";
import { useFieldSave } from "./useSettingSave";

export function GeneralGroup({
  data,
  locale,
  themePreview,
  visibleItems,
  onRefresh,
  onLocaleSaved,
  onThemePreview,
  resetEpoch,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  themePreview?: "system" | "light" | "dark" | null;
  visibleItems: ReadonlySet<SettingsItemId>;
  onRefresh: (trace?: string) => Promise<void>;
  onLocaleSaved: (loc: ManagerLocale) => void;
  onThemePreview: (theme: "system" | "light" | "dark") => void;
  resetEpoch: number;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const cfg = data.settings;
  const pluginMode = Boolean(data.plugin_mode);

  const [theme, setTheme] = useState<"system" | "light" | "dark">(
    themePreview ?? cfg.theme ?? "system",
  );
  const displayedTheme = themePreview ?? theme;
  const [langChoice, setLangChoice] = useState<ManagerLocale>(locale);
  const [launchAtLogin, setLaunchAtLogin] = useState(Boolean(cfg.launch_at_login));
  const [hotkey, setHotkey] = useState(cfg.screenshot_hotkey || "");

  const langSave = useFieldSave(uiLang);
  const themeSave = useFieldSave(uiLang);
  const launchSave = useFieldSave(uiLang);
  const hotkeySave = useFieldSave(uiLang);

  useEffect(() => {
    setTheme(themePreview ?? cfg.theme ?? "system");
  }, [cfg.theme, themePreview, resetEpoch]);

  useEffect(() => {
    setLangChoice(locale);
  }, [locale, resetEpoch]);

  useEffect(() => {
    setLaunchAtLogin(Boolean(cfg.launch_at_login));
  }, [cfg.launch_at_login, resetEpoch]);

  useEffect(() => {
    setHotkey(cfg.screenshot_hotkey || "");
  }, [cfg.screenshot_hotkey, resetEpoch]);

  const handleLanguage = (next: ManagerLocale) => {
    const prev = langChoice;
    if (!shouldCommitSetting(next, prev)) return;
    setLangChoice(next);
    void langSave.run(
      async () => {
        await api("/api/v1/settings", { language: next });
        onLocaleSaved(next);
        await onRefresh();
      },
      () => setLangChoice(prev),
    );
  };

  const handleTheme = (next: "system" | "light" | "dark") => {
    const prev = displayedTheme;
    if (!shouldCommitSetting(next, prev)) return;
    setTheme(next);
    onThemePreview(next);
    applyTheme(next);
    void themeSave.run(
      async () => {
        await traceUiSave(async (trace) => {
          await api("/api/v1/settings", { theme: next }, { trace });
          await onRefresh(trace);
        });
      },
      () => {
        setTheme(prev);
        onThemePreview(prev);
        applyTheme(prev);
      },
    );
  };

  const handleLaunchAtLogin = (next: boolean) => {
    const prev = launchAtLogin;
    if (!shouldCommitSetting(next, prev)) return;
    setLaunchAtLogin(next);
    void launchSave.run(
      async () => {
        await api("/api/v1/settings", { launch_at_login: next });
        await onRefresh();
      },
      () => setLaunchAtLogin(prev),
    );
  };

  const commitHotkey = () => {
    const saved = (cfg.screenshot_hotkey || "").trim();
    const next = hotkey.trim();
    if (!shouldCommitSetting(next, saved)) {
      if (hotkey !== saved) setHotkey(saved);
      hotkeySave.clearError();
      return;
    }
    void hotkeySave.run(
      async () => {
        await api("/api/v1/settings", { screenshot_hotkey: next });
        setHotkey(next);
        await onRefresh();
      },
      () => setHotkey(saved),
    );
  };

  return (
    <SettingGroup title={en ? "General" : "常规"}>
      {visibleItems.has("language") ? (
        <SettingRow
          title={en ? "Language" : "界面语言"}
          error={langSave.error}
        >
          <div class="st-row-control-wrap">
            <SavedHint token={langSave.hintToken} lang={uiLang} />
            <SegmentedControl
              value={langChoice}
              ariaLabel={en ? "Language" : "界面语言"}
              onChange={handleLanguage}
              options={[
                { value: "zh-CN", label: "简体中文" },
                { value: "en-US", label: "English" },
              ]}
            />
          </div>
        </SettingRow>
      ) : null}

      {visibleItems.has("theme") ? (
        <SettingRow title={en ? "Theme" : "主题"} error={themeSave.error}>
          <div class="st-row-control-wrap">
            <SavedHint token={themeSave.hintToken} lang={uiLang} />
            <SegmentedControl
              value={displayedTheme}
              ariaLabel={en ? "Theme" : "主题"}
              onChange={handleTheme}
              options={[
                { value: "system", label: en ? "System" : "跟随系统" },
                { value: "light", label: en ? "Light" : "浅色" },
                { value: "dark", label: en ? "Dark" : "深色" },
              ]}
            />
          </div>
        </SettingRow>
      ) : null}

      {!pluginMode && visibleItems.has("launch_at_login") ? (
        <SettingRow
          title={en ? "Start in the tray at login" : "开机后在托盘中静默启动"}
          error={launchSave.error}
        >
          <div class="st-row-control-wrap">
            <SavedHint token={launchSave.hintToken} lang={uiLang} />
            <Switch
              checked={launchAtLogin}
              disabled={launchSave.saving}
              onChange={handleLaunchAtLogin}
            />
          </div>
        </SettingRow>
      ) : null}

      {visibleItems.has("screenshot_hotkey") ? (
        <SettingRow
          title={en ? "Screenshot shortcut" : "截图翻译快捷键"}
          controlWidth="medium"
          error={hotkeySave.error}
        >
          <div
            class="st-row-control-wrap"
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitHotkey();
              }
            }}
          >
            <SavedHint token={hotkeySave.hintToken} lang={uiLang} />
            <TextInput
              class="st-hotkey-input"
              placeholder="Alt+Shift+A"
              value={hotkey}
              disabled={hotkeySave.saving}
              onValueInput={(v) => {
                setHotkey(v);
                hotkeySave.clearError();
              }}
              onBlur={commitHotkey}
            />
          </div>
        </SettingRow>
      ) : null}
    </SettingGroup>
  );
}
