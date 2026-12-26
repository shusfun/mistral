export type FaultActionKind =
  | "retry"
  | "open-logs"
  | "open-settings-advanced"
  | "open-local-models"
  | "open-runtime";

const NON_RETRY_ZH_RE = /重试不会成功|无法重试/;
const NON_RETRY_EN_RE =
  /retry(?:ing)?\s+(?:won't|will\s+not)\s+help|(?:cannot|can't|unable\s+to)\s+retry/i;
const RETRY_RE = /重试|\bretry\b/i;
const LOGS_RE = /运行日志|查看日志|日志查看|\b(?:logs|log\s+tab)\b/i;
const SETTINGS_ADVANCED_RE =
  /设置\s*(?:→|->)\s*高级|\bsettings\s*(?:→|->|>)\s*advanced\b/i;
const LOCAL_MODELS_RE = /去本地模型|\b(?:open|go\s+to)\s+local\s+models\b/i;

const ACTION_LABELS: Record<FaultActionKind, string> = {
  retry: "重试",
  "open-logs": "查看运行日志",
  "open-settings-advanced": "设置 → 高级",
  "open-local-models": "去本地模型",
  "open-runtime": "查看运行时",
};

/** 从故障文案推出必须出现的按钮；「重试不会成功」时禁止 retry。 */
export function requiredFaultActions(message: string): {
  required: FaultActionKind[];
  forbidden: FaultActionKind[];
} {
  const text = typeof message === "string" ? message : "";
  if (!text.trim()) {
    return { required: [], forbidden: [] };
  }
  const required: FaultActionKind[] = [];
  const forbidden: FaultActionKind[] = [];

  if (NON_RETRY_ZH_RE.test(text) || NON_RETRY_EN_RE.test(text)) {
    forbidden.push("retry");
  } else if (RETRY_RE.test(text)) {
    required.push("retry");
  }
  if (LOGS_RE.test(text)) {
    required.push("open-logs");
  }
  if (SETTINGS_ADVANCED_RE.test(text)) {
    required.push("open-settings-advanced");
  }
  if (LOCAL_MODELS_RE.test(text)) {
    required.push("open-local-models");
  }
  return { required, forbidden };
}

/** 校验实际给出的按钮与文案一致，返回违例描述（空数组=一致）。 */
export function checkFaultActions(
  message: string,
  actions: readonly FaultActionKind[],
): string[] {
  const { required, forbidden } = requiredFaultActions(message);
  const actual = new Set(actions);
  const violations: string[] = [];

  for (const kind of forbidden) {
    if (actual.has(kind)) {
      violations.push(
        `文案禁止「${ACTION_LABELS[kind]}」，但仍给出了该按钮（${kind}）`,
      );
    }
  }
  for (const kind of required) {
    if (!actual.has(kind)) {
      violations.push(
        `文案提到「${ACTION_LABELS[kind]}」，但缺少对应按钮（${kind}）`,
      );
    }
  }
  return violations;
}

export interface OcrEmptyAction {
  kind: FaultActionKind;
  label: string;
  route?: "settings" | "tasks" | "local-models";
  subPath?: string;
}

/** 按故障文案推出 OCR 失败空态按钮；「重试不会成功」时不返回重试按钮。 */
export function resolveOcrEmptyActions(
  message: string,
  en: boolean,
): OcrEmptyAction[] {
  const { required, forbidden } = requiredFaultActions(message);
  const actions: OcrEmptyAction[] = [];
  if (
    !forbidden.includes("retry") &&
    (required.includes("retry") || required.length === 0)
  ) {
    actions.push({ kind: "retry", label: en ? "Retry" : "重试" });
  }
  if (required.includes("open-settings-advanced")) {
    actions.push({
      kind: "open-settings-advanced",
      label: en ? "Settings → Advanced" : "去设置 → 高级",
      route: "settings",
      subPath: "advanced",
    });
  }
  if (required.includes("open-logs")) {
    actions.push({
      kind: "open-logs",
      label: en ? "View logs" : "查看运行日志",
      route: "tasks",
      subPath: "logs/ocr",
    });
  }
  if (required.includes("open-local-models")) {
    actions.push({
      kind: "open-local-models",
      label: en ? "Open Local models" : "去本地模型",
      route: "local-models",
      subPath: "models",
    });
  }
  return actions;
}
