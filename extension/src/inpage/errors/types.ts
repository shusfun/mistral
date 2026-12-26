export type PageUiLang = "zh-CN" | "en";

export const DEFAULT_UI_LANG: PageUiLang = "zh-CN";

export function normalizePageLang(lang?: string | null): PageUiLang {
  return (lang || "").toLowerCase().startsWith("en") ? "en" : DEFAULT_UI_LANG;
}

export interface PageErrorAction {
  kind: "open-settings" | "open-manager" | "reload-page";
  route?: string;
  zhLabel: string;
  enLabel: string;
}

export interface PageErrorSpec {
  zh: string;
  en: string;
  action?: PageErrorAction;
}

export const ACTION_CHANNELS: PageErrorAction = {
  kind: "open-manager",
  route: "channels",
  zhLabel: "去渠道设置",
  enLabel: "Open Channels",
};

export const ACTION_INSTANCES: PageErrorAction = {
  kind: "open-manager",
  route: "instances",
  zhLabel: "查看本地模型",
  enLabel: "Open Instances",
};

export const ACTION_PAIR: PageErrorAction = {
  kind: "open-settings",
  route: "manager",
  zhLabel: "打开管理器连接",
  enLabel: "Open Manager Settings",
};

export const ACTION_MANAGER: PageErrorAction = {
  kind: "open-manager",
  zhLabel: "打开管理器排查",
  enLabel: "Open mistral",
};

export const ACTION_RELOAD: PageErrorAction = {
  kind: "reload-page",
  zhLabel: "刷新页面",
  enLabel: "Refresh page",
};

export function isContextInvalidatedMessage(msg: string): boolean {
  return /Extension context invalidated|Receiving end does not exist|message port closed/i.test(
    msg,
  );
}
