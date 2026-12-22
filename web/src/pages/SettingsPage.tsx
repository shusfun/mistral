import { useEffect, useState } from "preact/hooks";
import {
  Badge,
  Button,
  FeedbackBanner,
  IconDownload,
  IconRefresh,
  IconTrash,
  MetricGrid,
  NumberStepper,
  SegmentedControl,
  Select,
  SettingGroup,
  SettingRow,
  Switch,
  TextInput,
  Textarea,
  applyTheme,
  confirmAction,
  feedbackStore,
  formatBytes,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import sharedRules from "@shared/translation-rules.json";
import { ApiError, api, isDesktopMode, nativeCommand, traceUiSave } from "../api";
import { t, toUiLang, type ManagerLocale } from "../i18n";
import type { StatusResponse } from "../types";
import { parseUpdateCheck, type UpdateCheckView } from "../update-check";

export type { UpdateCheckView } from "../update-check";

const MiB = 1024 * 1024;

export function SettingsPage({
  data,
  locale,
  trayUpdateCheck,
  onRefresh,
  onLocaleSaved,
  onThemePreview,
  onManagerQuit,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  trayUpdateCheck: { result?: UpdateCheckView; error?: string } | null;
  onRefresh: (trace?: string) => Promise<void>;
  onLocaleSaved: (loc: ManagerLocale) => void;
  onThemePreview: (theme: "system" | "light" | "dark") => void;
  onManagerQuit: () => void;
}) {
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const cfg = data.settings;
  const [freshCheck, setFreshCheck] = useState<UpdateCheckView | null>(null);
  const [legacyDir, setLegacyDir] = useState<{
    exists: boolean;
    path: string;
    bytes: number;
  } | null>(null);

  const refreshLegacyDir = async () => {
    try {
      const s = await api<{ exists: boolean; path: string; bytes: number }>(
        "/api/v1/storage/legacy",
      );
      setLegacyDir(s);
    } catch {
      // non-fatal
    }
  };

  useEffect(() => {
    void refreshLegacyDir();
  }, []);

  useEffect(() => {
    if (!trayUpdateCheck) return;
    if (trayUpdateCheck.error) {
      feedbackStore.reportError(
        "updates-check",
        new Error(trayUpdateCheck.error),
        uiLang,
      );
    } else if (trayUpdateCheck.result) {
      setFreshCheck(trayUpdateCheck.result);
      feedbackStore.setBanner("updates-check", {
        tone: trayUpdateCheck.result.available ? "info" : "success",
        message: trayUpdateCheck.result.available
          ? en
            ? `Update available: v${trayUpdateCheck.result.manifest?.version?.replace(/^v/, "")}`
            : `发现新版本 v${trayUpdateCheck.result.manifest?.version?.replace(/^v/, "")}`
          : en
            ? `You are on the latest version (${data.version}).`
            : `当前已是最新版本（${data.version}）。`,
      });
    }
  }, [trayUpdateCheck]);

  const [theme, setTheme] = useState<"system" | "light" | "dark">(
    cfg.theme || "system",
  );
  const [langChoice, setLangChoice] = useState<ManagerLocale>(locale);
  const [autoStart, setAutoStart] = useState(cfg.auto_start);
  const [idleMinutes, setIdleMinutes] = useState(cfg.idle_minutes ?? 30);
  const [maxRunning, setMaxRunning] = useState(
    cfg.max_running_deployments ?? 0,
  );
  const [launchAtLogin, setLaunchAtLogin] = useState(
    Boolean(cfg.launch_at_login),
  );
  const [screenshotHotkey, setScreenshotHotkey] = useState(
    cfg.screenshot_hotkey || "",
  );
  const [mirrorsText, setMirrorsText] = useState(
    (cfg.mirrors || []).join("\n"),
  );
  const [allowedExtText, setAllowedExtText] = useState(
    (cfg.allowed_extensions || []).join("\n"),
  );

  // Unified Translation Routing, Cloud Chat / DeepL & Daily Quotas
  const [routing, setRouting] = useState<"local-first" | "local-only" | "cloud-only">(
    cfg.translate_routing || "local-first",
  );
  const [defaultTargetLang, setDefaultTargetLang] = useState(
    cfg.default_target_lang || "zh-CN",
  );
  const [protectedTermsText, setProtectedTermsText] = useState(
    (cfg.protected_terms ?? []).join("\n"),
  );
  const [serviceType, setServiceType] = useState<"chat" | "deepl">(
    cfg.cloud_service_type || "chat",
  );
  const [cloudUrl, setCloudUrl] = useState(
    cfg.cloud_api_url || "https://api.siliconflow.cn/v1/chat/completions",
  );
  const [cloudModel, setCloudModel] = useState(
    cfg.cloud_model || "tencent/Hunyuan-MT-7B",
  );
  const [cloudKeyInput, setCloudKeyInput] = useState("");
  const [clearCloudKey, setClearCloudKey] = useState(false);
  const [deeplUrl, setDeeplUrl] = useState(cfg.deepl_url || "");
  const [deeplKeyInput, setDeeplKeyInput] = useState("");
  const [clearDeeplKey, setClearDeeplKey] = useState(false);
  const [dailyReqLimit, setDailyReqLimit] = useState(
    cfg.daily_request_limit ?? 0,
  );
  const [dailyTokLimit, setDailyTokLimit] = useState(
    cfg.daily_token_limit ?? 0,
  );
  const [cacheBudgetMiB, setCacheBudgetMiB] = useState(
    Math.round((cfg.cache_budget_bytes || 512 * MiB) / MiB),
  );

  const handleCheckUpdate = () =>
    runTracked(
      { key: "updates:check", scope: "updates-check", lang: uiLang },
      async () => {
        const res = parseUpdateCheck(
          await api<unknown>("/api/v1/update/check", {}),
        );
        setFreshCheck(res);
        feedbackStore.setBanner("updates-check", {
          tone: res.available ? "info" : "success",
          message: res.available
            ? en
              ? `New version v${res.manifest?.version?.replace(/^v/, "")} is available (current: ${data.version}).`
              : `发现新版本 v${res.manifest?.version?.replace(/^v/, "")}（当前 ${data.version}），可点击安装更新。`
            : en
              ? `Already up to date (${data.version}).`
              : `当前已是最新版本（${data.version}）。`,
        });
      },
    );

  const handleInstallUpdate = async (force = false) => {
    await runTracked(
      { key: "updates:install", scope: "updates-check", lang: uiLang },
      async () => {
        try {
          if (isDesktopMode && !force) {
            await nativeCommand("update");
          } else {
            await api("/api/v1/update/install", { force });
          }
          await onRefresh();
          feedbackStore.setBanner("updates-check", {
            tone: "info",
            message: en
              ? "Downloading and verifying the update. You will be asked before restarting."
              : "正在下载并校验更新包，准备完成后会询问是否重启。",
          });
        } catch (err) {
          if (
            err instanceof ApiError &&
            err.message === "active_requests_running"
          ) {
            const ok = await confirmAction({
              message: en
                ? "Inference requests are currently running. Force update and restart anyway?"
                : "当前仍有进行中的推理请求，确定强制中断并更新重启吗？",
              danger: true,
              lang: uiLang,
            });
            if (ok) {
              await handleInstallUpdate(true);
            }
            return;
          }
          throw err;
        }
      },
    );
  };

  const handleSavePreferences = () =>
    runTracked(
      { key: "updates:save-prefs", scope: "updates-prefs", lang: uiLang },
      () =>
        traceUiSave(async (trace) => {
          const mirrors = mirrorsText
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
          const allowed_extensions = allowedExtText
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);

          onThemePreview(theme);
          applyTheme(theme);

          await api(
            "/api/v1/settings",
            {
              theme,
              language: langChoice,
              auto_start: autoStart,
              idle_minutes: Number(idleMinutes) || 0,
              max_running_deployments: Number(maxRunning) || 0,
              launch_at_login: launchAtLogin,
              screenshot_hotkey: screenshotHotkey.trim(),
              mirrors,
              allowed_extensions,
            },
            { trace },
          );
          onLocaleSaved(langChoice);
          await onRefresh(trace);
          toast(en ? "Preferences saved." : "运行与界面偏好已保存。", "success");
        }),
    );

  const handleSaveCloudSettings = () =>
    runTracked(
      { key: "updates:save-cloud", scope: "updates-cloud", lang: uiLang },
      async () => {
        await api("/api/v1/settings", {
          translate_routing: routing,
          default_target_lang: defaultTargetLang,
          protected_terms: protectedTermsText
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean),
          cloud_service_type: serviceType,
          cloud_api_url: cloudUrl.trim(),
          cloud_model: cloudModel.trim(),
          deepl_url: deeplUrl.trim(),
          daily_request_limit: Math.max(0, Math.floor(Number(dailyReqLimit) || 0)),
          daily_token_limit: Math.max(0, Math.floor(Number(dailyTokLimit) || 0)),
          cache_budget_bytes: Math.max(32, Math.floor(Number(cacheBudgetMiB) || 512)) * MiB,
          ...(clearCloudKey
            ? { clear_cloud_key: true }
            : cloudKeyInput.trim()
              ? { cloud_api_key: cloudKeyInput.trim() }
              : {}),
          ...(clearDeeplKey
            ? { clear_deepl_key: true }
            : deeplKeyInput.trim()
              ? { deepl_key: deeplKeyInput.trim() }
              : {}),
        });
        setCloudKeyInput("");
        setDeeplKeyInput("");
        setClearCloudKey(false);
        setClearDeeplKey(false);
        await onRefresh();
        toast(
          en
            ? "Saved translation service & cache quota settings."
            : "已保存翻译路由、云端服务与缓存限额配置。",
          "success",
        );
      },
    );

  const handleTestCloud = () =>
    runTracked(
      { key: "updates:test-cloud", scope: "updates-cloud", lang: uiLang },
      async () => {
        const res = await api<{ sample: string; provider: string }>(
          "/api/v1/cloud/test",
          {
            cloud_service_type: serviceType,
            cloud_api_url: cloudUrl.trim(),
            cloud_api_key: cloudKeyInput.trim() || undefined,
            cloud_model: cloudModel.trim(),
            deepl_url: deeplUrl.trim(),
            deepl_key: deeplKeyInput.trim() || undefined,
            target_lang: defaultTargetLang,
          },
        );
        feedbackStore.setBanner("updates-cloud", {
          tone: "success",
          message: en
            ? `Cloud connection verified (${res.provider}): "${res.sample}"`
            : `云端连接测试通过（${res.provider}）：「${res.sample}」`,
        });
        await onRefresh();
      },
    );

  const handleCleanupLegacyDir = async () => {
    if (!legacyDir?.exists) return;
    const ok = await confirmAction({
      title: en
        ? "Delete Legacy mistral-gui Data Folder"
        : "清理旧版 mistral-gui 残留目录",
      message: en
        ? `Permanently delete ${legacyDir.path} (${formatBytes(legacyDir.bytes, uiLang)})? Current mistral data is unaffected.`
        : `确定永久删除旧版目录 ${legacyDir.path}（释放 ${formatBytes(legacyDir.bytes, uiLang)}）吗？当前 mistral 数据目录不受影响。`,
      danger: true,
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked(
      { key: "updates:cleanup-legacy", scope: "updates-storage", lang: uiLang },
      async () => {
        await api("/api/v1/storage/legacy/cleanup", { confirm: true });
        await refreshLegacyDir();
        toast(
          en
            ? "Legacy mistral-gui directory removed."
            : "已清理旧版 mistral-gui 残留目录。",
          "success",
        );
      },
    );
  };

  const handleCleanupTemp = async () => {
    const ok = await confirmAction({
      message: en
        ? `Delete ${data.temp_storage.files} unfinished .part / staging file(s) (${formatBytes(data.temp_storage.bytes, uiLang)})? Active models are unaffected.`
        : `确定清理 ${data.temp_storage.files} 个未完成的断点续传暂存文件（释放 ${formatBytes(data.temp_storage.bytes, uiLang)}）吗？已安装模型不受影响。`,
      danger: true,
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked(
      { key: "updates:cleanup-temp", scope: "updates-storage", lang: uiLang },
      async () => {
        await api("/api/v1/storage/cleanup", {});
        await onRefresh();
        toast(
          en ? "Cleaned temporary staging files." : "已清理下载暂存文件。",
          "success",
        );
      },
    );
  };

  const handleQuitManager = async () => {
    const ok = await confirmAction({
      title: en ? "Quit mistral" : "彻底退出本地管理器",
      message: en
        ? "Stop all running inference engines and quit mistral?"
        : "确定停止所有运行中的模型引擎并彻底退出 mistral 吗？",
      danger: true,
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked(
      { key: "updates:quit", scope: "updates-prefs", lang: uiLang },
      async () => {
        if (isDesktopMode) {
          await nativeCommand("quit");
        } else {
          await api("/api/v1/manager/quit", {});
        }
        onManagerQuit();
      },
    );
  };

  const targetLangOptions = sharedRules.targetLanguages.map((l) => ({
    value: l.code,
    label: en ? `${l.enLabel} (${l.code})` : `${l.zhLabel} (${l.code})`,
  }));
  const ts = data.translation_store;

  return (
    <section class="panel mg-section">
      <div class="mg-page-head">
        <div class="mg-page-title-group">
          <h1 class="mg-page-title">{t(locale, "navUpdates")}</h1>
          <Badge tone={freshCheck?.available ? "info" : "neutral"}>
            {freshCheck?.available
              ? `v${freshCheck.manifest?.version?.replace(/^v/, "")}`
              : data.version}
          </Badge>
          <span class="hint">{data.platform}</span>
        </div>

        <div class="actions" style={{ margin: 0 }}>
          <Button
            size="sm"
            icon={<IconRefresh size={13} />}
            busy={store.isBusy("updates:check")}
            onClick={handleCheckUpdate}
          >
            {en ? "Check Updates" : "检查新版本"}
          </Button>
          {freshCheck?.available ? (
            <Button
              size="sm"
              variant="primary"
              icon={<IconDownload size={13} />}
              busy={store.isBusy("updates:install")}
              onClick={() => void handleInstallUpdate(false)}
            >
              {en
                ? `Install v${freshCheck.manifest?.version?.replace(/^v/, "")}`
                : `下载安装 v${freshCheck.manifest?.version?.replace(/^v/, "")}`}
            </Button>
          ) : null}
        </div>
      </div>

      <FeedbackBanner scope="updates-check" lang={uiLang} />

      {/* 1. Unified Translation Routing & Cloud Service */}
      <FeedbackBanner scope="updates-cloud" lang={uiLang} />

      <SettingGroup
        title={
          en
            ? "Translation Routing, Cloud Fallback & Quotas"
            : "统一翻译路由、云端服务与限额（桌面与轻译扩展共用）"
        }
        actions={
          <div class="actions" style={{ margin: 0 }}>
            <Button
              size="sm"
              busy={store.isBusy("updates:test-cloud")}
              onClick={handleTestCloud}
            >
              {en ? "Test Cloud" : "测试云端连接"}
            </Button>
            <Button
              size="sm"
              variant="primary"
              busy={store.isBusy("updates:save-cloud")}
              onClick={handleSaveCloudSettings}
            >
              {en ? "Save Service Config" : "保存服务配置"}
            </Button>
          </div>
        }
      >
        <SettingRow
          title={en ? "Routing Policy" : "默认路由策略"}
          description={
            routing === "local-first"
              ? en
                ? "Cold-start viewport segments use cloud immediately; remaining segments use local model once ready."
                : "冷启动期间视口段落先行走云端，本地就绪后其余段落切回本地推理。"
              : routing === "local-only"
                ? en
                  ? "Never sends any text to cloud endpoints."
                  : "严格仅本地推理，绝不向云端发送任何内容。"
                : en
                  ? "Uses configured cloud service for all uncached segments."
                  : "所有未命中缓存的段落均走云端服务。"
          }
        >
          <SegmentedControl
            value={routing}
            onChange={(v) => setRouting(v)}
            options={[
              { value: "local-first", label: en ? "Local First" : "本地优先" },
              { value: "local-only", label: en ? "Local Only" : "仅本地" },
              { value: "cloud-only", label: en ? "Cloud Only" : "仅云端" },
            ]}
          />
        </SettingRow>

        <SettingRow
          title={en ? "Default Target Language" : "默认目标语言"}
          controlWidth="medium"
        >
          <Select
            value={defaultTargetLang}
            options={targetLangOptions}
            onValueChange={(v) => setDefaultTargetLang(v)}
          />
        </SettingRow>

        <SettingRow
          title={
            en
              ? "Terms Kept Untranslated (one per line)"
              : "保留原文的术语（每行一个）"
          }
          description={
            en
              ? "Added to the built-in list of development terms and code identifiers."
              : "在内置的开发术语和代码标识符之外追加。"
          }
          vertical
        >
          <Textarea
            rows={3}
            placeholder="Qingyi"
            value={protectedTermsText}
            onValueInput={(v) => setProtectedTermsText(v)}
          />
        </SettingRow>

        <SettingRow title={en ? "Cloud Provider Type" : "云端接口类型"}>
          <SegmentedControl
            value={serviceType}
            onChange={(v) => setServiceType(v)}
            options={[
              { value: "chat", label: "OpenAI Chat" },
              { value: "deepl", label: "DeepL API" },
            ]}
          />
        </SettingRow>

        {serviceType === "chat" ? (
          <>
            <SettingRow
              title={en ? "Cloud API URL" : "云端 Chat Completions 地址"}
              controlWidth="wide"
            >
              <TextInput
                value={cloudUrl}
                onValueInput={(v) => setCloudUrl(v)}
              />
            </SettingRow>

            <SettingRow
              title={en ? "Cloud Model Name" : "云端模型名称"}
              controlWidth="wide"
            >
              <TextInput
                value={cloudModel}
                onValueInput={(v) => setCloudModel(v)}
              />
            </SettingRow>

            <SettingRow
              title={en ? "Cloud API Key" : "云端 API Key"}
              description={
                data.has_cloud_key
                  ? en
                    ? "Encrypted locally — leave blank to keep"
                    : "已加密保存，留空保留原值"
                  : en
                    ? "Encrypted locally via DPAPI / Keychain"
                    : "经系统 DPAPI / 钥匙串加密保存"
              }
              controlWidth="wide"
            >
              <div class="actions" style={{ margin: 0, width: "100%" }}>
                <div style={{ flex: 1 }}>
                  <TextInput
                    type="password"
                    placeholder={data.has_cloud_key ? "••••••••" : "sk-..."}
                    autocomplete="off"
                    value={cloudKeyInput}
                    onValueInput={(v) => {
                      setCloudKeyInput(v);
                      setClearCloudKey(false);
                    }}
                  />
                </div>
                {data.has_cloud_key ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setClearCloudKey(true);
                      setCloudKeyInput("");
                      toast(
                        en
                          ? "Click Save to clear stored key."
                          : "点击「保存服务配置」确认清除。",
                        "info",
                      );
                    }}
                  >
                    {en ? "Clear" : "清除"}
                  </Button>
                ) : null}
              </div>
            </SettingRow>
          </>
        ) : (
          <>
            <SettingRow
              title={en ? "DeepL Endpoint (optional)" : "DeepL 自定义地址（留空按 :fx 自动区分免费/专业版）"}
              controlWidth="wide"
            >
              <TextInput
                placeholder="https://api-free.deepl.com/v2/translate"
                value={deeplUrl}
                onValueInput={(v) => setDeeplUrl(v)}
              />
            </SettingRow>

            <SettingRow
              title="DeepL Auth Key"
              description={
                data.has_deepl_key
                  ? en
                    ? "Encrypted locally — leave blank to keep"
                    : "已加密保存，留空保留原值"
                  : en
                    ? "Encrypted locally via DPAPI / Keychain"
                    : "经系统 DPAPI / 钥匙串加密保存"
              }
              controlWidth="wide"
            >
              <TextInput
                type="password"
                placeholder={data.has_deepl_key ? "••••••••" : "...:fx"}
                autocomplete="off"
                value={deeplKeyInput}
                onValueInput={(v) => {
                  setDeeplKeyInput(v);
                  setClearDeeplKey(false);
                }}
              />
            </SettingRow>
          </>
        )}

        <SettingRow
          title={en ? "Daily Cloud Request Cap" : "每日云端请求次数上限"}
          description={en ? "0 = unlimited" : "0 表示不限制"}
          controlWidth="narrow"
        >
          <NumberStepper
            en={en}
            name={en ? "Daily cloud requests" : "每日云端请求上限"}
            min={0}
            max={1000000}
            value={dailyReqLimit}
            onValueInput={(v) => setDailyReqLimit(Number(v) || 0)}
          />
        </SettingRow>

        <SettingRow
          title={en ? "Daily Cloud Token Cap" : "每日云端 Token 上限"}
          description={en ? "0 = unlimited" : "0 表示不限制"}
          controlWidth="narrow"
        >
          <NumberStepper
            en={en}
            name={en ? "Daily cloud tokens" : "每日云端 Token 上限"}
            min={0}
            max={1000000000}
            value={dailyTokLimit}
            onValueInput={(v) => setDailyTokLimit(Number(v) || 0)}
          />
        </SettingRow>

        <SettingRow
          title={en ? "Cross-Site Model Cache Quota (MiB)" : "跨网站模型缓存上限（MiB）"}
          description={
            en
              ? "Evicts oldest model results first; never deletes packs or user revisions"
              : "超限时按写入顺序淘汰旧模型译文，绝不删除词库与人工修订"
          }
          controlWidth="narrow"
        >
          <NumberStepper
            en={en}
            name={en ? "Model cache quota" : "模型缓存配额"}
            unit="MiB"
            min={32}
            max={16384}
            value={cacheBudgetMiB}
            onValueInput={(v) => setCacheBudgetMiB(Number(v) || 512)}
          />
        </SettingRow>
      </SettingGroup>

      {/* 2.Appearance & Runtime Preferences */}
      <FeedbackBanner scope="updates-prefs" lang={uiLang} />

      <SettingGroup
        title={en ? "Appearance & Runtime Preferences" : "外观与运行偏好"}
        actions={
          <div class="actions" style={{ margin: 0 }}>
            <Button
              variant="primary"
              size="sm"
              busy={store.isBusy("updates:save-prefs")}
              onClick={handleSavePreferences}
            >
              {en ? "Save Preferences" : "保存偏好"}
            </Button>
            <Button
              variant="danger"
              size="sm"
              busy={store.isBusy("updates:quit")}
              onClick={() => void handleQuitManager()}
            >
              {en ? "Quit Manager" : "彻底退出管理器"}
            </Button>
          </div>
        }
      >
        <SettingRow title={en ? "Theme" : "外观主题"}>
          <SegmentedControl
            value={theme}
            onChange={(next) => {
              setTheme(next);
              onThemePreview(next);
              applyTheme(next);
            }}
            options={[
              { value: "system", label: en ? "System" : "跟随系统" },
              { value: "light", label: en ? "Light" : "浅色" },
              { value: "dark", label: en ? "Dark" : "深色" },
            ]}
          />
        </SettingRow>

        <SettingRow title={en ? "Interface Language" : "界面语言"}>
          <SegmentedControl
            value={langChoice}
            onChange={(next) => setLangChoice(next)}
            options={[
              { value: "zh-CN", label: "简体中文" },
              { value: "en-US", label: "English" },
            ]}
          />
        </SettingRow>

        <SettingRow
          title={en ? "Screenshot Hotkey" : "全局截图翻译快捷键"}
          controlWidth="medium"
        >
          <TextInput
            placeholder="Alt+Shift+A"
            value={screenshotHotkey}
            onValueInput={(v) => setScreenshotHotkey(v)}
          />
        </SettingRow>

        <SettingRow
          title={en ? "How Long Before Auto-Stop (minutes)" : "空闲多久后自动停止模型（分钟）"}
          description={
            en
              ? "Default 30 min; 0 keeps engine loaded until Quit"
              : "默认 30 分钟无请求后退出推理子进程释放显存；填 0 不自动停止"
          }
          controlWidth="narrow"
        >
          <NumberStepper
            en={en}
            name={en ? "Idle auto-stop" : "空闲自动停止"}
            unit={en ? "min" : "分钟"}
            min={0}
            max={1440}
            value={idleMinutes}
            onValueInput={(v) => setIdleMinutes(Number(v) || 0)}
          />
        </SettingRow>

        <SettingRow
          title={en ? "Max Running Deployments" : "并发运行实例数上限"}
          description={
            en ? "0 uses automatic memory guard" : "填 0 按可用内存自动保护"
          }
          controlWidth="narrow"
        >
          <NumberStepper
            en={en}
            name={en ? "Max running deployments" : "并发运行实例数上限"}
            min={0}
            max={32}
            value={maxRunning}
            onValueInput={(v) => setMaxRunning(Number(v) || 0)}
          />
        </SettingRow>

        <SettingRow
          title={en ? "Auto-Start Default Model" : "请求到达时自动唤醒默认模型"}
        >
          <Switch checked={autoStart} onChange={(c) => setAutoStart(c)} />
        </SettingRow>

        <SettingRow
          title={en ? "Launch Minimized at Login" : "开机登录时静默启动到系统托盘"}
        >
          <Switch
            checked={launchAtLogin}
            onChange={(c) => setLaunchAtLogin(c)}
          />
        </SettingRow>

        <SettingRow
          title={
            en
              ? "HTTPS Download Mirror Prefixes"
              : "HTTPS 下载镜像前缀（每行一个）"
          }
          vertical
        >
          <Textarea
            rows={2}
            placeholder="https://hf-mirror.com/"
            value={mirrorsText}
            onValueInput={(v) => setMirrorsText(v)}
          />
        </SettingRow>

        <SettingRow
          title={
            en
              ? "Additional Allowed Extension IDs"
              : "额外允许访问的浏览器扩展 ID（每行一个）"
          }
          vertical
        >
          <Textarea
            rows={2}
            placeholder="epficbaecbjclndbkkkdoliihpnbdejm"
            value={allowedExtText}
            onValueInput={(v) => setAllowedExtText(v)}
          />
        </SettingRow>
      </SettingGroup>

      {/* 3. SQLite Cache, Usage, OCR & Legacy Cleanup */}
      <FeedbackBanner scope="updates-storage" lang={uiLang} />

      <SettingGroup
        title={
          en
            ? "Translation Cache, Usage, OCR & Legacy Cleanup"
            : "翻译缓存、用量统计、本地 OCR 与旧缓存清理"
        }
      >
        {ts ? (
          <MetricGrid
            items={[
              {
                label: en ? "Model Cache" : "模型缓存（本地/云端）",
                value: `${ts.local_cache_entries} / ${ts.cloud_cache_entries} (${formatBytes(ts.model_cache_bytes, uiLang)})`,
              },
              {
                label: en ? "Packs / Revisions" : "词库词条 / 人工修订",
                value: `${ts.pack_entries} / ${ts.revisions}`,
              },
              {
                label: en ? "Today Cloud Req / Tok" : "今日云端请求 / Token",
                value: `${ts.usage?.today_cloud_requests ?? 0} / ${ts.usage?.today_cloud_tokens ?? 0}`,
              },
              {
                label: en ? "Cache Hit Rate" : "查询命中 / 总查询",
                value: `${ts.hits} / ${ts.lookups}`,
              },
            ]}
          />
        ) : null}

        <SettingRow
          title={en ? "Pending & Persisted Model Cache" : "模型翻译缓存维护"}
          description={
            en
              ? `Pending buffer: ${ts?.pending_entries ?? 0} item(s) · Total DB blocks: ${formatBytes(ts?.total_block_bytes ?? 0, uiLang)}`
              : `内存待写缓冲 ${ts?.pending_entries ?? 0} 条 · 数据库块总占用 ${formatBytes(ts?.total_block_bytes ?? 0, uiLang)}`
          }
        >
          <div class="actions" style={{ margin: 0 }}>
            <Button
              size="sm"
              disabled={(ts?.pending_entries ?? 0) === 0}
              onClick={() =>
                void api("/api/v1/cache/flush", {}).then(() => onRefresh())
              }
            >
              {en ? "Flush Buffer" : "立即提交待写"}
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={(ts?.model_entries ?? 0) === 0 && (ts?.pending_entries ?? 0) === 0}
              onClick={async () => {
                const ok = await confirmAction({
                  message: en
                    ? "Clear all local and cloud model cache entries? Dictionaries and user revisions are preserved."
                    : "确定清空全部本地与云端模型译文缓存吗？词库包与人工修订将完整保留。",
                  danger: true,
                  lang: uiLang,
                });
                if (!ok) return;
                await api("/api/v1/cache/clear", {});
                await onRefresh();
                toast(
                  en ? "Model cache cleared." : "已清空模型译文缓存。",
                  "success",
                );
              }}
            >
              {en ? "Clear Model Cache" : "清空模型缓存"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                await api("/api/v1/usage/clear", {});
                await onRefresh();
                toast(en ? "Usage counters reset." : "已重置用量统计。", "info");
              }}
            >
              {en ? "Reset Usage" : "重置用量"}
            </Button>
          </div>
        </SettingRow>

        {legacyDir?.exists ? (
          <SettingRow
            title={
              en
                ? "Legacy mistral-gui Data Folder Detected"
                : "检测到旧版 mistral-gui 数据目录残留"
            }
            description={`${legacyDir.path} · ${formatBytes(legacyDir.bytes, uiLang)}`}
          >
            <Button
              size="sm"
              variant="danger"
              icon={<IconTrash size={12} />}
              busy={store.isBusy("updates:cleanup-legacy")}
              onClick={() => void handleCleanupLegacyDir()}
            >
              {en ? "Delete Legacy Folder" : "清理旧版残留目录"}
            </Button>
          </SettingRow>
        ) : null}

        <SettingRow
          title={
            en
              ? `Local OCR Runtime (${data.ocr.engine})`
              : `本地离线 OCR 识别引擎（${data.ocr.engine}）`
          }
          description={
            data.ocr.installed
              ? en
                ? `${formatBytes(data.ocr.disk_bytes, uiLang)} on disk · ${data.ocr.running ? "Warm" : "Idle"}`
                : `占用 ${formatBytes(data.ocr.disk_bytes, uiLang)} · ${data.ocr.running ? "热备中" : "空闲未占内存"}`
              : en
                ? `Not installed (~${formatBytes(data.ocr.download_bytes, uiLang)} download, on-demand for image/screenshot OCR)`
                : `未安装（约 ${formatBytes(data.ocr.download_bytes, uiLang)}，仅图片/截图翻译按需使用）`
          }
        >
          {!data.ocr.installed ? (
            <Button
              size="sm"
              icon={<IconDownload size={13} />}
              busy={store.isBusy("updates:ocr-dl")}
              onClick={() =>
                void runTracked(
                  {
                    key: "updates:ocr-dl",
                    scope: "updates-storage",
                    lang: uiLang,
                  },
                  async () => {
                    await api("/api/v1/ocr/install", {});
                    await onRefresh();
                  },
                )
              }
            >
              {en ? "Download OCR" : "下载安装"}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="danger"
              icon={<IconTrash size={12} />}
              busy={store.isBusy("updates:ocr-del")}
              onClick={async () => {
                const ok = await confirmAction({
                  message: en
                    ? "Remove local OCR runtime files from disk?"
                    : "确定从本机移除本地 OCR 运行时文件吗？",
                  danger: true,
                  lang: uiLang,
                });
                if (!ok) return;
                await api("/api/v1/ocr/delete", {});
                await onRefresh();
              }}
            >
              {en ? "Remove" : "卸载"}
            </Button>
          )}
        </SettingRow>

        <SettingRow
          title={
            en
              ? "Resumable Download Cache (.part / .staging)"
              : "未完成的下载暂存文件（.part / .staging）"
          }
          description={
            en
              ? `${data.temp_storage.files} file(s) · ${formatBytes(data.temp_storage.bytes, uiLang)}`
              : `共 ${data.temp_storage.files} 个文件 · 占用 ${formatBytes(data.temp_storage.bytes, uiLang)}`
          }
        >
          <Button
            size="sm"
            variant="danger"
            disabled={data.temp_storage.files === 0}
            busy={store.isBusy("updates:cleanup-temp")}
            onClick={() => void handleCleanupTemp()}
          >
            {en ? "Clean Staging" : "清理暂存"}
          </Button>
        </SettingRow>
      </SettingGroup>
    </section>
  );
}
