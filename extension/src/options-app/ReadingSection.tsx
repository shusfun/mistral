import { useEffect, useState } from "preact/hooks";
import {
  Badge,
  Button,
  FeedbackBanner,
  IconExternalLink,
  IconFileText,
  SegmentedControl,
  Select,
  SettingGroup,
  SettingRow,
  Switch,
  feedbackStore,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import sharedRules from "@shared/translation-rules.json";
import type { TranslationStyleConfig } from "../types";
import { DEFAULT_UI_LANG } from "../inpage/errors-lite";
import { BilingualTypographyDisclosure } from "./BilingualTypographyDisclosure";
import { applyThemeDom, runTracedUiOp, scopedRpc } from "./rpc";
import { SiteRulesGroup } from "./SiteRulesGroup";
import type { SettingsView, Theme } from "./types";

// Mirrors the in-page fallbacks in src/inpage/marks.ts (quiet margin-note look).
const DEFAULT_STYLE: Required<TranslationStyleConfig> = {
  preset: "default",
  opacity: 0.9,
  gapPx: 4,
  strokePx: 2,
  insetPx: 8,
};

export function ReadingSection({
  config,
  onSavedConfig,
  lang,
}: {
  config: SettingsView;
  onSavedConfig: (next: SettingsView) => void;
  lang: UiLang;
}) {
  const store = useFeedbackStore();
  const en = lang === "en";

  const [mode, setMode] = useState<"chinese" | "bilingual">(config.mode);
  const [targetLang, setTargetLang] = useState<string>(
    config.targetLang || "zh-CN",
  );
  const [translateAttributes, setTranslateAttributes] = useState<boolean>(
    config.translateAttributes !== false,
  );
  const [theme, setTheme] = useState<Theme>(config["ui.theme"] || "system");
  const [locale, setLocale] = useState<"zh-CN" | "en">(
    config["ui.locale"] || DEFAULT_UI_LANG,
  );
  const [progressVisible, setProgressVisible] = useState<boolean>(
    config["ui.progressVisible"] !== false,
  );
  const [styleCfg, setStyleCfg] = useState<Required<TranslationStyleConfig>>({
    ...DEFAULT_STYLE,
    ...(config["ui.translationStyle"] || {}),
  });
  const [readingDirty, setReadingDirty] = useState(false);

  const [fileAccessAllowed, setFileAccessAllowed] = useState<boolean | null>(
    null,
  );
  const [commands, setCommands] = useState<chrome.commands.Command[]>([]);

  // Keep immediate appearance prefs synced without clobbering unsaved reading drafts (E-11).
  useEffect(() => {
    setTheme(config["ui.theme"] || "system");
    setLocale(config["ui.locale"] || DEFAULT_UI_LANG);
    setProgressVisible(config["ui.progressVisible"] !== false);
  }, [config["ui.theme"], config["ui.locale"], config["ui.progressVisible"]]);

  useEffect(() => {
    if (readingDirty) return;
    setMode(config.mode);
    setTargetLang(config.targetLang || "zh-CN");
    setTranslateAttributes(config.translateAttributes !== false);
    setStyleCfg({
      ...DEFAULT_STYLE,
      ...(config["ui.translationStyle"] || {}),
    });
  }, [
    config.mode,
    config.targetLang,
    config.translateAttributes,
    config["ui.translationStyle"],
    readingDirty,
  ]);

  useEffect(() => {
    try {
      chrome.extension?.isAllowedFileSchemeAccess?.((allowed) => {
        setFileAccessAllowed(Boolean(allowed));
      });
    } catch {
      setFileAccessAllowed(null);
    }
    try {
      chrome.commands?.getAll?.((list) => {
        setCommands(list || []);
      });
    } catch {
      // ignore in non-extension test environments
    }
  }, []);

  const handleSaveReading = () =>
    runTracked({ key: "reading:save", scope: "reading", lang }, async () => {
      await runTracedUiOp("reading-save", async (t) => {
        const rpc = scopedRpc(t);
        await rpc.send("SAVE", {
          config: {
            mode,
            targetLang,
            translateAttributes,
          },
          trace: t,
        });
        await rpc.send("PREFERENCES", {
          theme,
          visible: progressVisible,
          translationStyle: styleCfg,
        });
        onSavedConfig(await rpc.send<SettingsView>("PRIVATE"));
      });
      setReadingDirty(false);
      toast(
        en ? "Reading preferences saved." : "阅读、目标语言与译文样式已保存。",
        "success",
      );
    });

  // Q-51: Immediate preference save with automatic rollback + error banner if persistence fails!
  const handleImmediatePref = async (patch: {
    nextTheme?: Theme;
    nextVisible?: boolean;
    nextLocale?: "zh-CN" | "en";
  }) => {
    const prevTheme = theme;
    const prevVisible = progressVisible;
    const prevLocale = locale;

    if (patch.nextTheme !== undefined) {
      setTheme(patch.nextTheme);
      applyThemeDom(patch.nextTheme);
    }
    if (patch.nextVisible !== undefined) setProgressVisible(patch.nextVisible);
    if (patch.nextLocale !== undefined) setLocale(patch.nextLocale);

    try {
      await runTracedUiOp("preferences-save", async (t) => {
        const rpc = scopedRpc(t);
        await rpc.send("PREFERENCES", {
          theme: patch.nextTheme ?? prevTheme,
          visible: patch.nextVisible ?? prevVisible,
          locale: patch.nextLocale ?? prevLocale,
        });
        onSavedConfig(await rpc.send<SettingsView>("PRIVATE"));
      });
      toast(
        en ? "Appearance preference updated." : "界面外观与显示偏好已更新。",
        "success",
      );
    } catch (err) {
      // Roll back optimistic state on failure (Q-51)
      setTheme(prevTheme);
      applyThemeDom(prevTheme);
      setProgressVisible(prevVisible);
      setLocale(prevLocale);
      feedbackStore.reportError("reading", err, lang);
    }
  };

  const savedStyle: Required<TranslationStyleConfig> = {
    ...DEFAULT_STYLE,
    ...(config["ui.translationStyle"] || {}),
  };
  const isReadingDirty =
    mode !== config.mode ||
    targetLang !== (config.targetLang || "zh-CN") ||
    translateAttributes !== (config.translateAttributes !== false) ||
    styleCfg.opacity !== savedStyle.opacity ||
    styleCfg.gapPx !== savedStyle.gapPx ||
    styleCfg.strokePx !== savedStyle.strokePx ||
    styleCfg.insetPx !== savedStyle.insetPx;

  const targetLangOptions = sharedRules.targetLanguages.map((l) => ({
    value: l.code,
    label: en ? l.enLabel : l.zhLabel,
  }));

  return (
    <section class="page panel">
      <FeedbackBanner scope="reading" lang={lang} />

      <SettingGroup
        title={en ? "Translation & Display" : "翻译语言与展示方式"}
        actions={
          <Button
            size="sm"
            variant="primary"
            disabled={!isReadingDirty}
            busy={store.isBusy("reading:save")}
            onClick={handleSaveReading}
          >
            {en ? "Save Preferences" : "保存阅读设置"}
          </Button>
        }
      >
        <SettingRow
          title={en ? "Default target language" : "默认目标语言"}
          controlWidth="medium"
        >
          <Select
            value={targetLang}
            options={targetLangOptions}
            onValueChange={(v) => {
              setReadingDirty(true);
              setTargetLang(v);
            }}
          />
        </SettingRow>

        <SettingRow
          title={en ? "Reading mode" : "网页显示模式"}
          description={
            mode === "bilingual"
              ? en
                ? "Inserts translation inside original blocks without breaking tables or flex layouts."
                : "在原段落内嵌显示译文，不破坏表格与布局。"
              : en
                ? "Replaces paragraph text cleanly in-place."
                : "直接原位替换为译文。"
          }
        >
          <SegmentedControl
            value={mode}
            onChange={(v) => {
              setReadingDirty(true);
              setMode(v);
            }}
            options={[
              { value: "chinese", label: en ? "Translated" : "仅译文" },
              { value: "bilingual", label: en ? "Bilingual" : "双语对照" },
            ]}
          />
        </SettingRow>

        <SettingRow
          title={en ? "Translate UI attributes" : "翻译输入框提示与悬停提示"}
          description={
            en
              ? "Includes placeholder and title"
              : "包含输入框提示文字与悬停说明"
          }
        >
          <Switch
            checked={translateAttributes}
            onChange={(v) => {
              setReadingDirty(true);
              setTranslateAttributes(v);
            }}
          />
        </SettingRow>
      </SettingGroup>

      <BilingualTypographyDisclosure
        styleCfg={styleCfg}
        isReadingDirty={isReadingDirty}
        en={en}
        onChangeStyle={(updater) => {
          setReadingDirty(true);
          setStyleCfg(updater);
        }}
        onResetStyle={() => {
          setReadingDirty(true);
          setStyleCfg({ ...DEFAULT_STYLE });
        }}
      />

      <SettingGroup title={en ? "Appearance & Progress Bar" : "外观与进度条"}>
        <SettingRow title={en ? "Theme" : "外观主题"}>
          <SegmentedControl
            value={theme}
            onChange={(v) => void handleImmediatePref({ nextTheme: v })}
            options={[
              { value: "system", label: en ? "System" : "跟随系统" },
              { value: "light", label: en ? "Light" : "浅色" },
              { value: "dark", label: en ? "Dark" : "深色" },
            ]}
          />
        </SettingRow>

        <SettingRow title={en ? "Interface language" : "界面语言"}>
          <SegmentedControl
            value={locale}
            onChange={(v) => void handleImmediatePref({ nextLocale: v })}
            options={[
              { value: "zh-CN", label: "简体中文" },
              { value: "en", label: "English" },
            ]}
          />
        </SettingRow>

        <SettingRow
          title={
            en
              ? "Show progress pill while translating"
              : "翻译时显示右下角小进度条"
          }
          description={
            en
              ? "Only mounts during active translation; errors always surface."
              : "仅在激活翻译时挂载，关闭后仍可通过右键菜单随时查看。"
          }
        >
          <Switch
            checked={progressVisible}
            onChange={(v) => void handleImmediatePref({ nextVisible: v })}
          />
        </SettingRow>
      </SettingGroup>

      <SettingGroup
        title={en ? "PDF Reader & Shortcuts" : "内置 PDF 阅读器与快捷键"}
        actions={
          <>
            <Button
              size="sm"
              icon={<IconFileText size={14} />}
              onClick={() => {
                window.open(chrome.runtime.getURL("pdf.html"), "_blank");
              }}
            >
              {en ? "Open PDF Translator" : "打开 PDF 翻译器"}
            </Button>
            <Button
              size="sm"
              icon={<IconExternalLink size={13} />}
              onClick={() => {
                void chrome.tabs.create({
                  url: "chrome://extensions/shortcuts",
                });
              }}
            >
              {en ? "Shortcuts" : "修改快捷键"}
            </Button>
          </>
        }
      >
        <SettingRow
          title={en ? "Local file:// URL access" : "本地 file:// 网页访问权限"}
          description={
            fileAccessAllowed
              ? en
                ? "Enabled in browser extension settings."
                : "已在浏览器扩展详情中开启。"
              : en
                ? "Enable 'Allow access to file URLs' to translate local HTML files."
                : "如需直接右键翻译本地 HTML 文件，请在扩展详情页开启「允许访问文件网址」。"
          }
        >
          {fileAccessAllowed ? (
            <Badge tone="success">{en ? "Enabled" : "已开启"}</Badge>
          ) : (
            <Button
              size="sm"
              onClick={() => {
                void chrome.tabs.create({
                  url: `chrome://extensions/?id=${chrome.runtime.id}`,
                });
              }}
            >
              {en ? "Enable…" : "去开启…"}
            </Button>
          )}
        </SettingRow>

        {commands
          .filter((c) => c.name && c.name !== "_execute_action")
          .map((c) => (
            <SettingRow key={c.name} title={c.description || c.name}>
              <Badge>{c.shortcut || (en ? "Unassigned" : "未绑定")}</Badge>
            </SettingRow>
          ))}
      </SettingGroup>

      <SiteRulesGroup
        config={config}
        onSavedConfig={onSavedConfig}
        lang={lang}
      />
    </section>
  );
}
