import type {
  Config,
  SiteRule,
  TraceEvent,
  TranslationStyleConfig,
} from "../types";
import type { ManagerRoute } from "../manager-client";

export type Theme = "system" | "light" | "dark";
export type SectionId = "manager" | "reading" | "diagnostic";

export type SettingsView = Config & {
  paired?: boolean;
  sites?: Record<string, boolean>;
  siteRules?: Record<string, SiteRule>;
  "ui.theme"?: Theme;
  "ui.locale"?: "zh-CN" | "en";
  "ui.progressVisible"?: boolean;
  "ui.translationStyle"?: TranslationStyleConfig;
};

export interface ManagerConnectionStatus {
  reachable: boolean;
  updating: boolean;
  paired: boolean;
  connectionError?: string;
  managerVersion?: string;
  apiVersion?: number;
  // false when the manager's client API range excludes this extension (contract v1 §2).
  compatible?: boolean;
  incompatibleReason?: "manager_too_old" | "extension_too_old";
  routing?: string;
  routes?: ManagerRoute[];
  defaultTargetLang?: string;
  cloudConfigured?: boolean;
  heartbeatError?: string;
}

export interface LegacyBrowserCacheView {
  hasOpfsCache: boolean;
  opfsBytes: number;
  legacyStorageKeys: string[];
}

export interface TracePage {
  events: TraceEvent[];
  hasMore?: boolean;
  stats: {
    pending: number;
    flushes: number;
    diagnosticSubmittedBytes?: number;
    dropped: number;
  };
}
