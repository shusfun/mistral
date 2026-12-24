import type {
  Config,
  SiteRule,
  TraceEvent,
  TranslationStyleConfig,
} from "../types";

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
  managerVersion?: string;
  routing?: string;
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
