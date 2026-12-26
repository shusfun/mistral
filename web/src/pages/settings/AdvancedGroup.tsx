import { useEffect, useState } from "preact/hooks";
import {
  Button,
  SettingGroup,
  SettingRow,
  Textarea,
  applyTheme,
} from "@shared/design-system";
import { api } from "../../api";
import { toUiLang, type ManagerLocale } from "../../i18n";
import type { ManagerSettings, StatusResponse } from "../../types";
import { DangerConfirm } from "../../ui/danger-confirm";
import { SavedHint } from "../../ui/saved-hint";
import {
  buildResetConfirmSections,
  normalizeLines,
  shouldCommitSetting,
  validateMirrorsText,
  type SettingsItemId,
} from "./model";
import { useFieldSave } from "./useSettingSave";

export function AdvancedGroup({
  data,
  locale,
  visibleItems,
  onRefresh,
  onLocaleSaved,
  onThemePreview,
  onResetComplete,
  resetEpoch,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  visibleItems: ReadonlySet<SettingsItemId>;
  onRefresh: (trace?: string) => Promise<void>;
  onLocaleSaved: (loc: ManagerLocale) => void;
  onThemePreview: (theme: "system" | "light" | "dark") => void;
  onResetComplete: () => void;
  resetEpoch: number;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const cfg = data.settings;
  const pluginMode = Boolean(data.plugin_mode);

  const savedMirrorsText = (cfg.mirrors || []).join("\n");
  const savedExtText = (cfg.allowed_extensions || []).join("\n");

  const [mirrorsText, setMirrorsText] = useState(savedMirrorsText);
  const [allowedExtText, setAllowedExtText] = useState(savedExtText);
  const [mirrorValidationError, setMirrorValidationError] = useState<string | undefined>(undefined);
  const [resetOpen, setResetOpen] = useState(false);

  const mirrorsSave = useFieldSave(uiLang);
  const extSave = useFieldSave(uiLang);
  const resetSave = useFieldSave(uiLang);

  useEffect(() => {
    setMirrorsText(savedMirrorsText);
    setMirrorValidationError(undefined);
  }, [savedMirrorsText, resetEpoch]);

  useEffect(() => {
    setAllowedExtText(savedExtText);
  }, [savedExtText, resetEpoch]);

  const commitMirrors = () => {
    const nextList = normalizeLines(mirrorsText);
    const savedList = normalizeLines(savedMirrorsText);
    if (!shouldCommitSetting(nextList, savedList)) {
      setMirrorValidationError(undefined);
      mirrorsSave.clearError();
      return;
    }
    const validationErr = validateMirrorsText(mirrorsText, en);
    if (validationErr) {
      setMirrorValidationError(validationErr);
      return;
    }
    setMirrorValidationError(undefined);
    void mirrorsSave.run(
      async () => {
        await api("/api/v1/settings", { mirrors: nextList });
        setMirrorsText(nextList.join("\n"));
        await onRefresh();
      },
      () => setMirrorsText(savedMirrorsText),
    );
  };

  const commitAllowedExt = () => {
    const nextList = normalizeLines(allowedExtText);
    const savedList = normalizeLines(savedExtText);
    if (!shouldCommitSetting(nextList, savedList)) {
      extSave.clearError();
      return;
    }
    void extSave.run(
      async () => {
        await api("/api/v1/settings", { allowed_extensions: nextList });
        setAllowedExtText(nextList.join("\n"));
        await onRefresh();
      },
      () => setAllowedExtText(savedExtText),
    );
  };

  const handleConfirmReset = async () => {
    const ok = await resetSave.run(async () => {
      const res = await api<{ settings?: ManagerSettings }>("/api/v1/settings/reset", {});
      const nextTheme = res?.settings?.theme || "system";
      onThemePreview(nextTheme);
      applyTheme(nextTheme);
      if (res?.settings?.language === "zh-CN" || res?.settings?.language === "en-US") {
        onLocaleSaved(res.settings.language);
      }
      await onRefresh();
    });
    if (ok) {
      setResetOpen(false);
      onResetComplete();
    }
  };

  const showAdvancedCard =
    visibleItems.has("mirrors") || visibleItems.has("allowed_extensions");

  return (
    <>
      {showAdvancedCard ? (
        <SettingGroup title={en ? "Advanced" : "高级"}>
          {visibleItems.has("mirrors") ? (
            <SettingRow
              title={en ? "Download mirrors" : "下载镜像"}
              description={
                en
                  ? "Tried in order, e.g. https://hf-mirror.com/. Saves on blur."
                  : "按顺序尝试，例如 https://hf-mirror.com/；失焦自动保存。"
              }
              vertical
              error={mirrorValidationError || mirrorsSave.error}
            >
              <div class="st-row-control-wrap stretch">
                <Textarea
                  rows={2}
                  placeholder={
                    en
                      ? "One https:// URL per line; leave empty to use the official source"
                      : "每行一个 https:// 地址，留空用官方源"
                  }
                  value={mirrorsText}
                  disabled={mirrorsSave.saving}
                  onValueInput={(v) => {
                    setMirrorsText(v);
                    setMirrorValidationError(undefined);
                    mirrorsSave.clearError();
                  }}
                  onBlur={commitMirrors}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                      e.preventDefault();
                      commitMirrors();
                    }
                  }}
                />
                <div class="st-textarea-foot">
                  <SavedHint token={mirrorsSave.hintToken} lang={uiLang} />
                </div>
              </div>
            </SettingRow>
          ) : null}

          {visibleItems.has("allowed_extensions") ? (
            <SettingRow
              title={en ? "Extra allowed extension IDs" : "额外允许的扩展 ID"}
              description={
                en
                  ? "Only needed for self-built extensions, e.g. a 32-letter Chrome/Edge extension ID. Saves on blur."
                  : "仅自己构建的扩展需要填写，例如 32 位小写字母扩展 ID；失焦自动保存。"
              }
              vertical
              error={extSave.error}
            >
              <div class="st-row-control-wrap stretch">
                <Textarea
                  rows={2}
                  placeholder={
                    en
                      ? "One extension ID per line; leave empty to allow only the bundled Qingyi extension"
                      : "每行一个扩展 ID，留空只允许随附的轻译扩展"
                  }
                  value={allowedExtText}
                  disabled={extSave.saving}
                  onValueInput={(v) => {
                    setAllowedExtText(v);
                    extSave.clearError();
                  }}
                  onBlur={commitAllowedExt}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                      e.preventDefault();
                      commitAllowedExt();
                    }
                  }}
                />
                <div class="st-textarea-foot">
                  <SavedHint token={extSave.hintToken} lang={uiLang} />
                </div>
              </div>
            </SettingRow>
          ) : null}
        </SettingGroup>
      ) : null}

      {visibleItems.has("reset_settings") ? (
        <div class="st-danger-zone ui-danger-zone">
          <SettingGroup title={en ? "Danger zone" : "危险区"}>
            <SettingRow
              title={en ? "Reset all settings" : "重置所有设置"}
              description={
                en
                  ? "Restores tunable preferences and cache policy to defaults. Channels, tokens, language, glossary and cached translations are kept."
                  : "将可调偏好与缓存策略恢复为默认值；渠道、Token、界面语言、词库与缓存译文会保留。"
              }
              error={resetSave.error}
            >
              <div class="st-row-control-wrap">
                <SavedHint token={resetSave.hintToken} lang={uiLang} />
                <Button
                  size="sm"
                  variant="danger"
                  disabled={resetSave.saving}
                  onClick={() => setResetOpen(true)}
                >
                  {en ? "Reset all settings" : "重置所有设置"}
                </Button>
              </div>
            </SettingRow>
          </SettingGroup>
        </div>
      ) : null}

      <DangerConfirm
        open={resetOpen}
        level="global"
        title={en ? "Reset all settings" : "重置所有设置"}
        confirmLabel={en ? "Reset all settings" : "重置所有设置"}
        confirmName="mistral"
        detail={
          en
            ? "Settings below go back to defaults; the rest stays. This cannot be undone."
            : "下列设置恢复默认值，其余保持不变。重置后无法恢复。"
        }
        sections={buildResetConfirmSections({ pluginMode, lang: uiLang })}
        recoverable={false}
        busy={resetSave.saving}
        lang={uiLang}
        onCancel={() => {
          if (!resetSave.saving) setResetOpen(false);
        }}
        onConfirm={handleConfirmReset}
      />
    </>
  );
}
