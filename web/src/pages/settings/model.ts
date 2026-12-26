// 设置页纯逻辑模型：默认值重置载荷、校验、文案格式化与即改即存判定。
// 不依赖 Preact / DOM / api，便于 node 单测直接导入。

import type { SettingsGroupId } from "./search-index";

export {
  SETTINGS_GROUPS,
  buildSettingsSearchIndex,
  searchSettings,
  type SettingsGroupId,
  type SettingsGroupMeta,
  type SettingsItemId,
  type SettingsSearchEntry,
  type SettingsSearchResult,
} from "./search-index";

export function normalizeLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 比较即改即存的值是否发生变化；值未变返回 false，避免发送无意义请求。 */
export function shouldCommitSetting(next: unknown, saved: unknown): boolean {
  if (Array.isArray(next) && Array.isArray(saved)) {
    const a = next.map((x) => String(x).trim()).filter(Boolean);
    const b = saved.map((x) => String(x).trim()).filter(Boolean);
    if (a.length !== b.length) return true;
    return a.some((val, idx) => val !== b[idx]);
  }
  if (typeof next === "string" && typeof saved === "string") {
    return next.trim() !== saved.trim();
  }
  return !Object.is(next, saved);
}

export function parseIdleMinutesInput(
  raw: string,
): { ok: true; value: number } | { ok: false; error: "invalid" } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: false, error: "invalid" };
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 0 || num > 1440) {
    return { ok: false, error: "invalid" };
  }
  return { ok: true, value: num };
}

export function validateMirrorsText(text: string, en: boolean): string | null {
  const list = normalizeLines(text);
  for (const item of list) {
    try {
      const u = new URL(item);
      if (
        u.protocol !== "https:" ||
        !u.host ||
        u.username ||
        u.password ||
        u.search ||
        u.hash
      ) {
        return en
          ? `Invalid mirror URL: ${item} (use an HTTPS prefix without query or fragment)`
          : `镜像地址无效：${item}（请使用不含参数或锚点的 HTTPS 前缀）`;
      }
    } catch {
      return en ? `Invalid mirror URL: ${item}` : `镜像地址无效：${item}`;
    }
  }
  return null;
}

export function formatMaxRunningLabel(
  value: number | null | undefined,
  en: boolean,
): string {
  if (value === null || value === undefined || value === 0) {
    return en ? "Auto (by available memory)" : "自动（按可用内存）";
  }
  if (!Number.isFinite(value) || value < 0) {
    return en ? "Unknown" : "未知";
  }
  return String(Math.trunc(value));
}

const MAX_RUNNING_PRESETS = [1, 2, 3, 4, 6, 8, 12, 16, 32];

export function buildMaxRunningOptions(
  current: number,
  en: boolean,
): { value: string; label: string }[] {
  const values = new Set<number>(MAX_RUNNING_PRESETS);
  if (Number.isInteger(current) && current > 0 && current <= 32) {
    values.add(current);
  }
  const sorted = [...values].sort((a, b) => a - b);
  return [
    { value: "0", label: formatMaxRunningLabel(0, en) },
    ...sorted.map((n) => ({ value: String(n), label: formatMaxRunningLabel(n, en) })),
  ];
}

export type LegacyDirState =
  | { status: "checking" }
  | { status: "error"; message?: string }
  | { status: "not_found" }
  | { status: "exists"; path: string; bytes: number };

export interface LegacyDirView {
  status: LegacyDirState["status"];
  text: string;
  canDelete: boolean;
  canRetry: boolean;
}

export function deriveLegacyDirView(
  state: LegacyDirState,
  lang: "zh-CN" | "en",
  formatBytesFn: (bytes: number | null | undefined, lang?: string | null) => string,
): LegacyDirView {
  const en = lang === "en";
  switch (state.status) {
    case "checking":
      return {
        status: "checking",
        text: en ? "Checking legacy data directory…" : "正在检查旧版数据目录…",
        canDelete: false,
        canRetry: false,
      };
    case "error":
      return {
        status: "error",
        text: en ? "Check failed · Retry" : "检测失败 · 重试",
        canDelete: false,
        canRetry: true,
      };
    case "not_found":
      return {
        status: "not_found",
        text: en ? "No legacy data directory found." : "未发现旧版数据目录。",
        canDelete: false,
        canRetry: false,
      };
    case "exists":
      return {
        status: "exists",
        text: `${state.path} · ${formatBytesFn(state.bytes, lang)}`,
        canDelete: true,
        canRetry: false,
      };
  }
}

export interface SettingsResetPayload {
  theme: "system";
  language: "zh-CN";
  launch_at_login?: false;
  screenshot_hotkey: "";
  default_target_lang: "zh-CN";
  cold_start_fastlane: true;
  idle_minutes: 30 | 10;
  max_running_deployments: 0;
  auto_start: true;
  mirrors: [];
  allowed_extensions: [];
}

export interface GroupOffset {
  id: SettingsGroupId;
  top: number;
}

/**
 * 根据滚动位置计算当前高亮的设置分组：
 * - scrollTop 接近 0（<= 2）时恒为首个可见分组（包括短页整屏可见的场景）；
 * - 传入 scrollHeight 且滚动到底部（误差 2px 内）时取最后一个可见分组；
 * - 否则取最后一个 top <= scrollTop + threshold 的分组；
 * - 没有分组满足阈值时回退首个可见分组。
 */
export function pickActiveGroup(
  groupTops: readonly GroupOffset[],
  scrollTop: number,
  viewportHeight: number,
  threshold: number,
  scrollHeight?: number,
): SettingsGroupId | null {
  if (groupTops.length === 0) return null;
  if (!Number.isFinite(scrollTop) || scrollTop <= 2) {
    return groupTops[0].id;
  }
  if (
    scrollHeight !== undefined &&
    Number.isFinite(scrollHeight) &&
    scrollHeight > 0 &&
    Number.isFinite(viewportHeight) &&
    viewportHeight > 0 &&
    scrollTop + viewportHeight >= scrollHeight - 2
  ) {
    return groupTops[groupTops.length - 1].id;
  }
  const cutoff = scrollTop + (Number.isFinite(threshold) ? threshold : 0);
  let active = groupTops[0].id;
  for (const item of groupTops) {
    if (item.top <= cutoff) {
      active = item.id;
    }
  }
  return active;
}

/**
 * 对应后端默认值（internal/app/app.go:250-281、internal/app/app_state.go:243-251、
 * internal/app/plugin_bootstrap.go:20）。
 * 仅重置本页管理的设置字段；不含保留原文术语、渠道、Token 或其他页面字段。
 * 插件模式下省略 launch_at_login（后端会返回 409 plugin_managed_lifecycle）。
 * 后端 POST /api/v1/settings 拒绝空 language，因此恢复为 "zh-CN"。
 */
export function settingsResetPayload(opts?: {
  pluginMode?: boolean;
}): SettingsResetPayload {
  const pluginMode = Boolean(opts?.pluginMode);
  const payload: SettingsResetPayload = {
    theme: "system",
    language: "zh-CN",
    screenshot_hotkey: "",
    default_target_lang: "zh-CN",
    cold_start_fastlane: true,
    idle_minutes: pluginMode ? 10 : 30,
    max_running_deployments: 0,
    auto_start: true,
    mirrors: [],
    allowed_extensions: [],
  };
  if (!pluginMode) {
    payload.launch_at_login = false;
  }
  return payload;
}

/**
 * 对应后端 POST /api/v1/settings/reset（internal/app/http_settings.go:321-330）的字段集合。
 * 注意：此清单必须与后端 settingsReset 源码及注释严格一致。
 */
export const SETTINGS_RESET_FIELDS = [
  "theme",
  "backend",
  "auto_start",
  "idle_minutes",
  "mirrors",
  "max_running_deployments",
  "cold_start_fastlane",
  "cache_fallback_any",
  "default_target_lang",
  "cache_budget_bytes",
  "screenshot_hotkey",
  "launch_at_login",
  "cloud_image_confirmed",
] as const;

export const SETTINGS_PRESERVED_FIELDS = [
  "channels",
  "route_order",
  "token",
  "allowed_extensions",
  "protected_terms",
  "glossary_curate",
  "language",
  "deployments",
  "model",
  "engine",
  "highest_seen_version",
  "update_release_epoch",
  "translation_cache",
] as const;

const RESET_FIELD_LABELS: Record<(typeof SETTINGS_RESET_FIELDS)[number], { zh: string; en: string }> = {
  theme: { zh: "主题", en: "theme" },
  backend: { zh: "加速后端（引擎停止时）", en: "backend (when stopped)" },
  auto_start: { zh: "按需自动启动", en: "auto-start" },
  idle_minutes: { zh: "空闲自动停止时间", en: "idle stop timeout" },
  mirrors: { zh: "下载镜像", en: "download mirrors" },
  max_running_deployments: { zh: "同时运行实例上限", en: "max running deployments" },
  cold_start_fastlane: { zh: "冷启动快通道", en: "cold-start fast lane" },
  cache_fallback_any: { zh: "跨渠道缓存回退", en: "cache fallback" },
  default_target_lang: { zh: "默认目标语言", en: "default target language" },
  cache_budget_bytes: { zh: "缓存空间上限", en: "cache budget" },
  screenshot_hotkey: { zh: "截图快捷键", en: "screenshot shortcut" },
  launch_at_login: { zh: "开机静默启动", en: "launch at login" },
  cloud_image_confirmed: { zh: "云端识图确认", en: "cloud image confirmation" },
};

const PRESERVED_FIELD_LABELS: Record<(typeof SETTINGS_PRESERVED_FIELDS)[number], { zh: string; en: string }> = {
  channels: { zh: "渠道", en: "channels" },
  route_order: { zh: "渠道顺序", en: "channel order" },
  token: { zh: "访问 Token", en: "access token" },
  allowed_extensions: { zh: "额外允许的扩展 ID", en: "extra allowed extensions" },
  protected_terms: { zh: "全局保留原文术语", en: "protected terms" },
  glossary_curate: { zh: "术语整理设置", en: "glossary curate settings" },
  language: { zh: "界面语言", en: "interface language" },
  deployments: { zh: "实例配置", en: "deployments" },
  model: { zh: "模型引用", en: "model references" },
  engine: { zh: "运行时引用", en: "engine references" },
  highest_seen_version: { zh: "已见最高版本", en: "highest seen version" },
  update_release_epoch: { zh: "更新纪元", en: "update release epoch" },
  translation_cache: { zh: "翻译缓存数据", en: "translation cache data" },
};

/** 用户认得出的内部字段合并成一项，不把「更新纪元」这类实现细节直接列给用户。 */
const INTERNAL_PRESERVED = new Set(["highest_seen_version", "update_release_epoch", "model", "engine"]);

/** 重置确认弹窗分组：将被重置 / 会保留，每项一条，便于核对。 */
export function buildResetConfirmSections(opts?: {
  pluginMode?: boolean;
  lang?: "zh-CN" | "en";
}): { title: string; items: string[] }[] {
  const en = opts?.lang === "en";
  const resetKeys = SETTINGS_RESET_FIELDS.filter((k) => !(opts?.pluginMode && k === "launch_at_login"));
  const preserved = SETTINGS_PRESERVED_FIELDS.filter((k) => !INTERNAL_PRESERVED.has(k)).map(
    (k) => PRESERVED_FIELD_LABELS[k][en ? "en" : "zh"],
  );
  preserved.push(en ? "installed models, runtimes and update records" : "已装模型、运行时与更新记录");
  return [
    { title: en ? "Will reset" : "将被重置", items: resetKeys.map((k) => RESET_FIELD_LABELS[k][en ? "en" : "zh"]) },
    { title: en ? "Will keep" : "会保留", items: preserved },
  ];
}

export interface LastCheckSummaryInput {
  checkedAt: number | null;
  status:
    | "never"
    | "checked"
    | "already_current"
    | "available"
    | "running"
    | "pending_restart"
    | "failed"
    | "completed";
  version?: string;
}

export function formatLastCheckText(
  input: LastCheckSummaryInput,
  lang: "zh-CN" | "en",
  formatRelativeFn: (ts: number, lang?: string | null) => string,
  formatRelativeTitleFn: (ts: number, lang?: string | null) => string,
): { text: string; title?: string } {
  const en = lang === "en";
  if (input.status === "never" || input.checkedAt === null || !Number.isFinite(input.checkedAt)) {
    return { text: en ? "Not checked yet" : "尚未检查" };
  }
  const rel = formatRelativeFn(input.checkedAt, lang);
  const title = formatRelativeTitleFn(input.checkedAt, lang);
  const rawVer = (input.version || "").trim();
  const ver = rawVer ? ` ${rawVer}` : "";
  if (input.status === "checked") {
    return {
      text: rawVer ? (en ? `${rel} (${rawVer})` : `${rel}（${rawVer}）`) : rel,
      title,
    };
  }
  let suffix = "";
  switch (input.status) {
    case "already_current":
      suffix = en
        ? rawVer
          ? `Up to date (${rawVer})`
          : "Up to date"
        : rawVer
          ? `已是最新（${rawVer}）`
          : "已是最新";
      break;
    case "available":
      suffix = en ? `Update available${ver}` : `发现新版本${ver}`;
      break;
    case "running":
      suffix = en ? "Updating…" : "正在更新…";
      break;
    case "pending_restart":
      suffix = en ? `Ready to restart${ver}` : `待重启完成更新${ver}`;
      break;
    case "failed":
      suffix = en ? "Last update failed" : "上次更新失败";
      break;
    case "completed":
      suffix = en ? "Updated" : "已完成更新";
      break;
  }
  return { text: `${rel} · ${suffix}`, title };
}

export interface TargetLangMeta {
  code: string;
  zhLabel: string;
  enLabel: string;
}

export interface TargetLangOption {
  value: string;
  label: string;
  title: string;
}

/** 生成默认目标语言下拉选项：标签只显示语言名，语言代码放在 title。 */
export function buildTargetLangOptions(
  languages: readonly TargetLangMeta[],
  en: boolean,
): TargetLangOption[] {
  return languages.map((l) => ({
    value: l.code,
    label: en ? l.enLabel : l.zhLabel,
    title: l.code,
  }));
}

export interface ColdStartView {
  disabled: boolean;
  note: string;
  showChannelsLink: boolean;
  tagLabel?: string;
}

/** 冷启动快通道视图模型：有阻塞原因时禁用开关并提示「暂不可用：<原因>」。 */
export function deriveColdStartView(
  blockReason: string,
  en: boolean,
): ColdStartView {
  const reason = blockReason.trim();
  if (reason) {
    return {
      disabled: true,
      note: en ? `Unavailable: ${reason}` : `暂不可用：${reason}`,
      showChannelsLink: true,
      tagLabel: en ? "Inactive" : "未生效",
    };
  }
  return {
    disabled: false,
    note: en
      ? "While the local model is starting, paragraphs on screen go to the next available channel first."
      : "本地模型启动期间，当前屏幕段落先交给下一个可用渠道。",
    showChannelsLink: false,
  };
}

export interface OcrStatusInput {
  installed: boolean;
  running?: boolean;
  engine?: string | null;
  diskBytes?: number | null;
  downloadSizeLabel: string;
}

export interface OcrStatusView {
  state: "ok" | "off";
  statusLabel: string;
  description: string;
}

/** 本地 OCR 引擎状态行文案：未安装直说「未安装 · 下载…」，已安装直说「已安装 · 占用…」。 */
export function deriveOcrStatusView(
  input: OcrStatusInput,
  lang: "zh-CN" | "en",
  formatBytesFn: (bytes: number | null | undefined, lang?: string | null) => string,
): OcrStatusView {
  const en = lang === "en";
  if (!input.installed) {
    const size = input.downloadSizeLabel.trim();
    return {
      state: "off",
      statusLabel: en
        ? `Not installed · Download ${size}`
        : `未安装 · 下载${size}`,
      description: en
        ? "Needed for image and screenshot translation."
        : "图片和截图翻译需要它。",
    };
  }
  const occupied = formatBytesFn(input.diskBytes, lang);
  const engineName = (input.engine ?? "").trim();
  const runLabel = input.running
    ? en
      ? "Warm"
      : "已就绪"
    : en
      ? "Idle"
      : "空闲";
  return {
    state: input.running ? "ok" : "off",
    statusLabel: en ? `Installed · ${occupied}` : `已安装 · 占用 ${occupied}`,
    description: engineName ? `${engineName} · ${runLabel}` : runLabel,
  };
}

export interface UpdateGroupActionsView {
  pluginMode: boolean;
  showCheckButton: boolean;
  showInstallButton: boolean;
  managedLabel: string | null;
}

/** 更新组操作区视图模型：插件模式下隐藏检查与安装按钮，改显示 Berth 托管标识。 */
export function deriveUpdateGroupActions(opts: {
  pluginMode?: boolean;
  hasAvailableUpdate: boolean;
  updatePendingRestart: boolean;
  en: boolean;
}): UpdateGroupActionsView {
  const pluginMode = Boolean(opts.pluginMode);
  if (pluginMode) {
    return {
      pluginMode: true,
      showCheckButton: false,
      showInstallButton: false,
      managedLabel: opts.en ? "Updates managed by Berth" : "由 Berth 托管更新",
    };
  }
  return {
    pluginMode: false,
    showCheckButton: true,
    showInstallButton: opts.hasAvailableUpdate && !opts.updatePendingRestart,
    managedLabel: null,
  };
}
