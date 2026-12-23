// 配对审批弹窗：客户端名称和 6 位核对码放在最显眼的位置，任何页面都会弹出。
import { useEffect, useState } from "preact/hooks";
import { Button, Dialog, resolveError, toast } from "@shared/design-system";
import { api } from "../api";
import type { ClientPairingTicket, ClientType } from "../llm-types";
import { IconMonitor, IconPuzzle } from "../ui/icons";

export function clientTypeLabel(type: ClientType | undefined, en: boolean) {
  return type === "t3_powertools" ? "T3 PowerTools" : en ? "Browser extension" : "浏览器扩展";
}

export function ClientIcon({ type, size = 16 }: { type?: ClientType; size?: number }) {
  return type === "t3_powertools" ? <IconMonitor size={size} /> : <IconPuzzle size={size} />;
}

export function PairingDialog({
  pending,
  en,
  onDecided,
}: {
  pending: ClientPairingTicket[];
  en: boolean;
  onDecided: () => Promise<void> | void;
}) {
  const lang = en ? "en" : "zh-CN";
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [now, setNow] = useState(Date.now());
  const ticket = pending.find((p) => p.status === "pending" && !dismissed.has(p.request_id));

  useEffect(() => {
    if (!ticket) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticket?.request_id]);

  // 连接页的「审批」按钮会通过这个事件重新打开被暂时关掉的请求。
  useEffect(() => {
    const reopen = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      setDismissed((d) => {
        const next = new Set(d);
        next.delete(id);
        return next;
      });
    };
    window.addEventListener("mistral:review-pairing", reopen);
    return () => window.removeEventListener("mistral:review-pairing", reopen);
  }, []);

  if (!ticket) return null;

  const name = ticket.client_label || clientTypeLabel(ticket.client_type, en);
  const left = Math.max(0, Math.ceil((Date.parse(ticket.expires_at) - now) / 1000));
  const digits = (ticket.code || "").padEnd(6, " ").slice(0, 6).split("");

  const decide = async (approve: boolean) => {
    setBusy(approve ? "approve" : "reject");
    try {
      await api(`/api/v1/extension/pair/${approve ? "approve" : "reject"}`, { request_id: ticket.request_id });
      toast(
        approve ? (en ? `${name} is connected.` : `已允许 ${name} 连接。`) : en ? "Request declined." : "已拒绝这个请求。",
        approve ? "success" : "info",
      );
      await onDecided();
    } catch (err) {
      toast(resolveError(err, lang).message, "error");
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog
      open
      title={en ? "Allow this client to connect?" : "允许这个客户端连接吗？"}
      labelledById={`pair-${ticket.request_id}`}
      onClose={() => setDismissed((d) => new Set(d).add(ticket.request_id))}
    >
      <div class="pair-dialog">
        <div class="pair-client">
          <span class="pair-client-icon">
            <ClientIcon type={ticket.client_type} size={24} />
          </span>
          <div class="pair-client-name">{name}</div>
          <div class="pair-client-meta">
            {[clientTypeLabel(ticket.client_type, en), ticket.version ? `v${ticket.version}` : "", ticket.client_id || ticket.extension_id || ""]
              .filter(Boolean)
              .join(" · ")}
          </div>
        </div>
        <div>
          <div class="pair-code" aria-label={en ? `Verification code ${ticket.code}` : `核对码 ${ticket.code}`} role="img">
            {digits.map((d, i) => (
              <span key={i} aria-hidden="true">
                {d}
              </span>
            ))}
          </div>
          <p class="pair-hint">
            {en
              ? "Allow only if the client shows the same code."
              : "客户端里显示的核对码和这里一致，再点允许。"}
            {left > 0 ? (en ? ` Expires in ${left}s.` : ` ${left} 秒后过期。`) : en ? " This request has expired." : " 请求已过期。"}
          </p>
        </div>
        <div class="pair-actions">
          <Button busy={busy === "reject"} disabled={Boolean(busy)} onClick={() => void decide(false)}>
            {en ? "Decline" : "拒绝"}
          </Button>
          <Button variant="primary" busy={busy === "approve"} disabled={Boolean(busy) || left === 0} onClick={() => void decide(true)}>
            {en ? "Allow" : "允许"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
