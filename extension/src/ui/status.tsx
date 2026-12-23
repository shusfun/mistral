import type { ComponentChildren } from "preact";

// Status as "dot + words": the one way extension pages show a state.
export type StatusTone = "ok" | "pending" | "warning" | "error" | "idle";

export function StatusDot({
  tone,
  children,
  title,
}: {
  tone: StatusTone;
  children: ComponentChildren;
  title?: string;
}) {
  return (
    <span class="qy-status" data-tone={tone} title={title}>
      <span class="qy-status-dot" aria-hidden="true" />
      <span class="qy-status-text">{children}</span>
    </span>
  );
}

// Six-digit pairing code, one cell per digit so it can be compared at a glance.
export function PairCode({ code, label }: { code: string; label: string }) {
  const digits = code.replace(/\D/g, "").slice(0, 8).split("");
  return (
    <div class="qy-paircode" role="group" aria-label={`${label} ${code}`}>
      {digits.map((d, i) => (
        <span key={i} class="qy-paircode-cell" aria-hidden="true">
          {d}
        </span>
      ))}
    </div>
  );
}

// Skeleton lines for loading states; static, no looping motion.
export function SkeletonLines({ widths }: { widths: number[] }) {
  return (
    <div class="qy-skeleton" aria-hidden="true">
      {widths.map((w, i) => (
        <span key={i} style={{ width: `${w}%` }} />
      ))}
    </div>
  );
}
