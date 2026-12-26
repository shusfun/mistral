// 设置页分组元数据、搜索索引与纯过滤函数（无 Preact / DOM / api 依赖）。

export type SettingsGroupId =
  | "general"
  | "translation"
  | "runtime"
  | "storage"
  | "update"
  | "advanced";

export type SettingsItemId =
  | "language"
  | "theme"
  | "launch_at_login"
  | "screenshot_hotkey"
  | "default_target_lang"
  | "cold_start_fastlane"
  | "cloud_usage"
  | "idle_minutes"
  | "max_running_deployments"
  | "auto_start"
  | "ocr_engine"
  | "unfinished_downloads"
  | "legacy_data"
  | "current_version"
  | "last_update_check"
  | "mirrors"
  | "allowed_extensions"
  | "reset_settings";

export interface SettingsGroupMeta {
  id: SettingsGroupId;
  labelZh: string;
  labelEn: string;
  descZh?: string;
  descEn?: string;
}

export const SETTINGS_GROUPS: readonly SettingsGroupMeta[] = [
  { id: "general", labelZh: "常规", labelEn: "General" },
  {
    id: "translation",
    labelZh: "翻译默认",
    labelEn: "Translation",
    descZh: "桌面端、浏览器扩展和 T3 PowerTools 共用。",
    descEn: "Shared by the desktop app, browser extensions and T3 PowerTools.",
  },
  { id: "runtime", labelZh: "本地模型运行", labelEn: "Local runtime" },
  {
    id: "storage",
    labelZh: "存储与组件",
    labelEn: "Storage & components",
    descZh: "翻译缓存在「缓存」页管理。",
    descEn: "Translation cache is managed on the Cache page.",
  },
  { id: "update", labelZh: "更新", labelEn: "Updates" },
  { id: "advanced", labelZh: "高级", labelEn: "Advanced" },
];

export interface SettingsSearchEntry {
  id: SettingsItemId;
  groupId: SettingsGroupId;
  titleZh: string;
  titleEn: string;
  keywordsZh: readonly string[];
  keywordsEn: readonly string[];
}

export interface SettingsSearchResult {
  isFiltering: boolean;
  groups: SettingsGroupId[];
  items: SettingsItemId[];
  byGroup: Record<SettingsGroupId, SettingsItemId[]>;
}

const ALL_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  { id: "language", groupId: "general", titleZh: "界面语言", titleEn: "Language", keywordsZh: ["语言", "中文", "英文"], keywordsEn: ["locale", "chinese", "english"] },
  { id: "theme", groupId: "general", titleZh: "主题", titleEn: "Theme", keywordsZh: ["外观", "浅色", "深色", "跟随系统"], keywordsEn: ["appearance", "light", "dark", "system"] },
  { id: "launch_at_login", groupId: "general", titleZh: "开机后在托盘中静默启动", titleEn: "Start in the tray at login", keywordsZh: ["开机", "自启", "托盘", "静默启动"], keywordsEn: ["login", "tray", "autostart", "boot"] },
  { id: "screenshot_hotkey", groupId: "general", titleZh: "截图翻译快捷键", titleEn: "Screenshot shortcut", keywordsZh: ["快捷键", "截图", "热键"], keywordsEn: ["hotkey", "shortcut", "screenshot", "capture"] },
  { id: "default_target_lang", groupId: "translation", titleZh: "默认目标语言", titleEn: "Default target language", keywordsZh: ["目标语言", "译文语言"], keywordsEn: ["target", "translation", "output language"] },
  { id: "cold_start_fastlane", groupId: "translation", titleZh: "冷启动快通道", titleEn: "Cold-start fast lane", keywordsZh: ["快通道", "冷启动", "云端先行", "回退"], keywordsEn: ["fast lane", "cold start", "fallback", "cloud"] },
  { id: "cloud_usage", groupId: "translation", titleZh: "云端用量", titleEn: "Cloud usage", keywordsZh: ["用量", "统计", "计数清零", "请求数", "Token"], keywordsEn: ["usage", "requests", "tokens", "reset counters"] },
  { id: "idle_minutes", groupId: "runtime", titleZh: "空闲多久后自动停止", titleEn: "Stop idle models after", keywordsZh: ["空闲", "自动停止", "显存", "分钟"], keywordsEn: ["idle", "auto stop", "vram", "memory", "minutes"] },
  { id: "max_running_deployments", groupId: "runtime", titleZh: "同时运行的实例上限", titleEn: "Running deployments at most", keywordsZh: ["实例上限", "并发", "自动", "可用内存"], keywordsEn: ["deployments", "instances", "limit", "max running", "concurrency"] },
  { id: "auto_start", groupId: "runtime", titleZh: "有请求时自动启动默认模型", titleEn: "Start the default model on demand", keywordsZh: ["自动启动", "按需启动", "默认模型"], keywordsEn: ["auto start", "on demand", "default model"] },
  { id: "ocr_engine", groupId: "storage", titleZh: "本地 OCR 引擎", titleEn: "Local OCR engine", keywordsZh: ["OCR", "图片识别", "截图", "安装", "移除"], keywordsEn: ["ocr", "image", "screenshot", "install", "remove"] },
  { id: "unfinished_downloads", groupId: "storage", titleZh: "未完成的下载", titleEn: "Unfinished downloads", keywordsZh: ["下载", "临时文件", "清理"], keywordsEn: ["temp", "partial", "cleanup", "download"] },
  { id: "legacy_data", groupId: "storage", titleZh: "旧版数据", titleEn: "Old mistral-gui data", keywordsZh: ["旧版", "mistral-gui", "迁移", "清理"], keywordsEn: ["legacy", "old data", "mistral-gui", "cleanup"] },
  { id: "current_version", groupId: "update", titleZh: "当前版本", titleEn: "Current version", keywordsZh: ["版本", "更新", "检查更新"], keywordsEn: ["version", "update", "check"] },
  { id: "last_update_check", groupId: "update", titleZh: "上次检查", titleEn: "Last checked", keywordsZh: ["检查时间", "更新状态", "最新", "重启"], keywordsEn: ["last checked", "latest", "release notes", "restart"] },
  { id: "mirrors", groupId: "advanced", titleZh: "下载镜像", titleEn: "Download mirrors", keywordsZh: ["镜像", "HTTPS", "下载源"], keywordsEn: ["mirror", "https", "source", "huggingface"] },
  { id: "allowed_extensions", groupId: "advanced", titleZh: "额外允许的扩展 ID", titleEn: "Extra allowed extension IDs", keywordsZh: ["扩展", "浏览器扩展", "白名单", "ID"], keywordsEn: ["extension", "allowlist", "browser"] },
  { id: "reset_settings", groupId: "advanced", titleZh: "重置所有设置", titleEn: "Reset all settings", keywordsZh: ["重置", "恢复默认", "危险区"], keywordsEn: ["reset", "defaults", "danger zone"] },
];

export function buildSettingsSearchIndex(opts?: {
  pluginMode?: boolean;
}): SettingsSearchEntry[] {
  if (!opts?.pluginMode) return [...ALL_SEARCH_ENTRIES];
  return ALL_SEARCH_ENTRIES.filter(
    (entry) => entry.id !== "launch_at_login" && entry.id !== "legacy_data",
  );
}

function emptyByGroup(): Record<SettingsGroupId, SettingsItemId[]> {
  return {
    general: [],
    translation: [],
    runtime: [],
    storage: [],
    update: [],
    advanced: [],
  };
}

export function searchSettings(
  query: string,
  index: readonly SettingsSearchEntry[] = buildSettingsSearchIndex(),
): SettingsSearchResult {
  const needle = query.trim().toLowerCase();
  const byGroup = emptyByGroup();
  const items: SettingsItemId[] = [];
  const seenGroups = new Set<SettingsGroupId>();
  const groups: SettingsGroupId[] = [];
  const tokens = needle ? needle.split(/\s+/).filter(Boolean) : [];

  for (const entry of index) {
    if (tokens.length > 0) {
      const haystack = [
        entry.titleZh,
        entry.titleEn,
        ...entry.keywordsZh,
        ...entry.keywordsEn,
      ]
        .join(" ")
        .toLowerCase();
      if (!tokens.every((tok) => haystack.includes(tok))) continue;
    }
    items.push(entry.id);
    byGroup[entry.groupId].push(entry.id);
    if (!seenGroups.has(entry.groupId)) {
      seenGroups.add(entry.groupId);
      groups.push(entry.groupId);
    }
  }

  return { isFiltering: tokens.length > 0, groups, items, byGroup };
}
