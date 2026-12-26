import type { ComponentChildren, JSX } from "preact";
import { normalizeUiLang } from "@shared/design-system/errors";

export type StatusState = "ok" | "active" | "queued" | "attention" | "fault" | "off" | "unknown";

export const STATUS_STATES: readonly StatusState[] = [
  "ok",
  "active",
  "queued",
  "attention",
  "fault",
  "off",
  "unknown",
] as const;

const STATUS_LABELS: Record<StatusState, { zh: string; en: string }> = {
  ok: { zh: "正常", en: "OK" },
  active: { zh: "进行中", en: "Active" },
  queued: { zh: "排队", en: "Queued" },
  attention: { zh: "需留意", en: "Attention" },
  fault: { zh: "故障", en: "Fault" },
  off: { zh: "停用", en: "Off" },
  unknown: { zh: "未知", en: "Unknown" },
};

export function statusLabel(state: StatusState, lang?: string | null): string {
  const entry = STATUS_LABELS[state] ?? STATUS_LABELS.unknown;
  return normalizeUiLang(lang) === "en" ? entry.en : entry.zh;
}

export function StatusText({
  state,
  label,
  title,
  lang,
  dot = true,
}: {
  state: StatusState;
  label?: ComponentChildren;
  title?: string;
  lang?: string | null;
  dot?: boolean;
}): JSX.Element {
  const text = label ?? statusLabel(state, lang);
  return (
    <span class="ui-status" data-state={state} title={title}>
      {dot ? <span class="ui-dot" aria-hidden="true" /> : null}
      <span class="ui-status-text">{text}</span>
    </span>
  );
}
