import { normalizeUiLang } from "@shared/design-system/errors";
import { formatBytes } from "@shared/design-system/format";

const DIAGNOSTICS_KEY_LABELS: Record<string, { zh: string; en: string }> = {
  version: { zh: "版本信息", en: "Version" },
  platform: { zh: "平台与架构", en: "Platform" },
  status: { zh: "运行时状态", en: "Runtime status" },
  config: { zh: "应用配置（已脱敏）", en: "Configuration (redacted)" },
  channels: { zh: "渠道列表（不含密钥）", en: "Channels (keys removed)" },
  route_health: { zh: "渠道健康状态", en: "Channel health" },
  live: { zh: "实时指标快照", en: "Live snapshot" },
  stats: { zh: "今日翻译统计", en: "Today's stats" },
  store_status: { zh: "翻译存储与缓存状态", en: "Store & cache status" },
  clients: { zh: "客户端与扩展（不含令牌）", en: "Clients & extensions (tokens removed)" },
  deployments: { zh: "部署实例", en: "Deployments" },
  operations: { zh: "任务记录", en: "Operations" },
  logs: { zh: "最近运行日志（已脱敏）", en: "Recent manager logs (redacted)" },
};

export function humanizeDiagnosticsKey(key: string, lang?: string | null): string {
  const hit = DIAGNOSTICS_KEY_LABELS[key];
  if (!hit) return key;
  return normalizeUiLang(lang) === "en" ? hit.en : hit.zh;
}

export interface DiagnosticsPackItem {
  key: string;
  label: string;
  bytes: number;
  sizeLabel: string;
}

export function summarizeDiagnosticsPack(
  diag: Record<string, unknown>,
  lang?: string | null,
): { items: DiagnosticsPackItem[]; totalBytes: number; totalSizeLabel: string } {
  const uiLang = normalizeUiLang(lang);
  const items: DiagnosticsPackItem[] = [];
  for (const [key, value] of Object.entries(diag)) {
    const serialized = value === undefined ? "null" : JSON.stringify(value);
    const bytes = serialized ? serialized.length : 0;
    items.push({
      key,
      label: humanizeDiagnosticsKey(key, uiLang),
      bytes,
      sizeLabel: formatBytes(bytes, uiLang),
    });
  }
  const full = JSON.stringify(diag);
  const totalBytes = full ? full.length : 0;
  return {
    items,
    totalBytes,
    totalSizeLabel: formatBytes(totalBytes, uiLang),
  };
}
