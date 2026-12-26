import { Button, IconExternalLink } from "@shared/design-system";
import { PairCode, SkeletonLines } from "../ui/status";
import { managerStatusLine, pairingCopy, type Phase } from "./manager-status";
import type { ManagerConnectionStatus } from "./types";

export function ManagerConnectionBody({
  phase,
  status,
  pairing,
  pairErrorMsg,
  pollWarning,
  en,
  onOpenManager,
}: {
  phase: Phase;
  status: ManagerConnectionStatus | null;
  pairing: { requestId: string; code: string } | null;
  pairErrorMsg: string | null;
  pollWarning: string | null;
  en: boolean;
  onOpenManager: () => void;
}) {
  const statusLine = managerStatusLine(status, en);
  const pairText = pairingCopy(en);

  if (phase === "checking") {
    return (
      <div class="qy-conn-body">
        <SkeletonLines widths={[72, 48]} />
      </div>
    );
  }
  if (phase === "offline" || phase === "updating" || phase === "unpaired") {
    return (
      <div class="qy-conn-body">
        <p>{statusLine.detail}</p>
      </div>
    );
  }
  if (phase === "incompatible") {
    return (
      <div class="qy-conn-body">
        <div class="qy-callout">
          <span class="qy-callout-title">
            {status?.incompatibleReason === "extension_too_old"
              ? en
                ? "This extension is older than mistral expects"
                : "轻译扩展版本过旧"
              : en
                ? "mistral is older than this extension expects"
                : "mistral 版本过旧"}
          </span>
          <span>{statusLine.detail}</span>
        </div>
      </div>
    );
  }
  if (phase === "rejected") {
    return (
      <div class="qy-conn-body">
        <div class="qy-callout" data-tone="error">
          <span class="qy-callout-title">
            {en ? "Pairing request declined" : "配对请求已被拒绝"}
          </span>
          <span>{pairText.rejectedDetail}</span>
        </div>
      </div>
    );
  }
  if (phase === "expired") {
    return (
      <div class="qy-conn-body">
        <div class="qy-callout">
          <span class="qy-callout-title">
            {en ? "Pairing request expired" : "配对请求已过期"}
          </span>
          <span>
            {en
              ? "The verification code timed out before approval. Start a new pairing request."
              : "核对码在确认前已超时失效，请重新发起配对。"}
          </span>
        </div>
      </div>
    );
  }
  if (phase === "failed") {
    return (
      <div class="qy-conn-body">
        <div class="qy-callout" data-tone="error">
          <span class="qy-callout-title">
            {en ? "Pairing failed" : "配对未能完成"}
          </span>
          <span>
            {pairErrorMsg ||
              (en ? "Please start a new pairing request." : "请重新发起配对。")}
          </span>
        </div>
      </div>
    );
  }
  if (phase === "connection-error") {
    return (
      <div class="qy-conn-body">
        <div class="qy-callout" data-tone="error">
          <span class="qy-callout-title">
            {en ? "Paired, but connection failed" : "已配对，但连接状态异常"}
          </span>
          <span>{statusLine.detail}</span>
        </div>
      </div>
    );
  }
  if (phase === "pairing" && pairing) {
    return (
      <div class="qy-conn-body">
        <div class="qy-pair">
          <PairCode code={pairing.code} label={en ? "Pairing code" : "核对码"} />
          <div class="qy-pair-hint">
            <strong>{pairText.title}</strong>
            <span>{pairText.description}</span>
            {pollWarning ? (
              <span style={{ color: "var(--color-warning)" }}>{pollWarning}</span>
            ) : null}
            <div>
              <Button
                size="sm"
                variant="ghost"
                icon={<IconExternalLink size={13} />}
                onClick={onOpenManager}
              >
                {pairText.openLabel}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }
  return null;
}
