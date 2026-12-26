import type { ComponentChildren, JSX } from "preact";
import { Button } from "@shared/design-system";

function BannerIcon({ tone }: { tone: "fault" | "attention" }) {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      class="ds-icon ui-fault-banner-icon"
      aria-hidden="true"
    >
      {tone === "attention" ? (
        <>
          <path d="m10.3 3.9-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3.1l-8-14a2 2 0 0 0-3.4 0Z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="9" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </>
      )}
    </svg>
  );
}

export interface FaultBannerAction {
  label: string;
  onClick: () => void;
  busy?: boolean;
  disabled?: boolean;
}

/** 故障条：`action` 单个直达按钮；`actions` 多个（文案同时提到重试/日志/设置时用，见 fault-actions.ts）。 */
export function FaultBanner({
  reason,
  impact,
  action,
  actions,
  tone = "fault",
}: {
  reason: ComponentChildren;
  impact?: ComponentChildren;
  action?: FaultBannerAction;
  actions?: readonly FaultBannerAction[];
  tone?: "fault" | "attention";
  lang?: string | null;
}): JSX.Element {
  const list = actions && actions.length > 0 ? actions : action ? [action] : [];
  return (
    <div
      class="ui-fault-banner"
      data-tone={tone}
      role={tone === "attention" ? "status" : "alert"}
    >
      <BannerIcon tone={tone} />
      <div class="ui-fault-banner-body">
        <strong class="ui-fault-banner-reason">{reason}</strong>
        {impact ? <span class="ui-fault-banner-impact">{impact}</span> : null}
      </div>
      {list.map((a) => (
        <Button
          key={a.label}
          variant="secondary"
          size="sm"
          class="ui-fault-banner-action"
          busy={a.busy}
          disabled={a.disabled}
          onClick={a.onClick}
        >
          {a.label}
        </Button>
      ))}
    </div>
  );
}
