// 配对审批弹窗：客户端名称和 6 位核对码放在最显眼的位置。
// 用户正在输入时不强行全屏打断，改为页面内联提示；关闭后提示可在「客户端与 API」继续审批。
import { useEffect, useRef, useState } from "preact/hooks";
import {
  Button,
  Dialog,
  FeedbackBanner,
  feedbackStore,
  toast,
} from "@shared/design-system";
import { api } from "../api";
import type { ClientPairingTicket, ClientType } from "../llm-types";
import { isEditableElementFocused } from "../nav-badges";
import { IconMonitor, IconPuzzle } from "../ui/icons";
import { pairingApproveLabel, pairingDialogTitle } from "../pairing-copy";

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
  onNotice,
}: {
  pending: ClientPairingTicket[];
  en: boolean;
  onDecided: () => Promise<void> | void;
  onNotice?: (notice: { requestId: string; name: string; code: string; mode: "deferred" | "dismissed" } | null) => void;
}) {
  const lang = en ? "en" : "zh-CN";
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const [deferred, setDeferred] = useState<Set<string>>(new Set());
  const [forcedOpen, setForcedOpen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [now, setNow] = useState(Date.now());
  const seenRef = useRef<Set<string>>(new Set());
  const blurTimerRef = useRef<number | undefined>(undefined);

  const ticket = pending.find((p) => p.status === "pending" && !dismissed.has(p.request_id));
  const shouldDeferSynchronously = Boolean(
    ticket &&
      !seenRef.current.has(ticket.request_id) &&
      !forcedOpen.has(ticket.request_id) &&
      typeof document !== "undefined" &&
      isEditableElementFocused(document.activeElement as HTMLElement | null),
  );
  const isDeferred = Boolean(
    ticket &&
      !forcedOpen.has(ticket.request_id) &&
      (deferred.has(ticket.request_id) || shouldDeferSynchronously),
  );

  // 清理已过期或已处理的请求记录
  useEffect(() => {
    const alive = new Set(pending.filter((p) => p.status === "pending").map((p) => p.request_id));
    setDismissed((prev) => {
      const next = new Set([...prev].filter((id) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
    setDeferred((prev) => {
      const next = new Set([...prev].filter((id) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
    setForcedOpen((prev) => {
      const next = new Set([...prev].filter((id) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
    for (const id of [...seenRef.current]) {
      if (!alive.has(id)) seenRef.current.delete(id);
    }
  }, [pending]);

  // 记录已看到的请求；若首次渲染时用户正在输入，则持久化到 deferred（在渲染期已同步拦截抢焦点）。
  useEffect(() => {
    if (!ticket) return;
    if (!seenRef.current.has(ticket.request_id)) {
      seenRef.current.add(ticket.request_id);
      if (shouldDeferSynchronously) {
        setDeferred((prev) => {
          const next = new Set(prev);
          next.add(ticket.request_id);
          return next;
        });
      }
    }
  }, [ticket?.request_id, shouldDeferSynchronously]);

  // 监听焦点移出输入控件，延迟 150ms 自动弹出暂缓的审批框（避开 Tab 切输入框误弹）
  useEffect(() => {
    if (!isDeferred || !ticket) return;
    const onFocusOut = () => {
      if (blurTimerRef.current !== undefined) window.clearTimeout(blurTimerRef.current);
      blurTimerRef.current = window.setTimeout(() => {
        blurTimerRef.current = undefined;
        if (!isEditableElementFocused(document.activeElement as HTMLElement | null)) {
          setDeferred((prev) => {
            const next = new Set(prev);
            next.delete(ticket.request_id);
            return next;
          });
          onNotice?.(null);
        }
      }, 150);
    };
    const onFocusIn = () => {
      if (blurTimerRef.current !== undefined) {
        window.clearTimeout(blurTimerRef.current);
        blurTimerRef.current = undefined;
      }
    };
    document.addEventListener("focusout", onFocusOut);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      if (blurTimerRef.current !== undefined) window.clearTimeout(blurTimerRef.current);
      document.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [isDeferred, ticket?.request_id]);

  // 同步暂缓内联提示给 App 主区
  useEffect(() => {
    if (ticket && isDeferred) {
      const name = ticket.client_label || clientTypeLabel(ticket.client_type, en);
      onNotice?.({ requestId: ticket.request_id, name, code: ticket.code, mode: "deferred" });
    }
  }, [ticket?.request_id, isDeferred, en]);

  useEffect(() => {
    if (!ticket) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticket?.request_id]);

  // 连接页或内联提示的「审批/查看」按钮通过这个事件重新打开被暂缓或关掉的请求。
  useEffect(() => {
    const reopen = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      setDismissed((d) => {
        const next = new Set(d);
        next.delete(id);
        return next;
      });
      setDeferred((d) => {
        const next = new Set(d);
        next.delete(id);
        return next;
      });
      setForcedOpen((d) => {
        const next = new Set(d);
        next.add(id);
        return next;
      });
      feedbackStore.clearBanner("pairing-dialog");
      onNotice?.(null);
    };
    window.addEventListener("mistral:review-pairing", reopen);
    return () => window.removeEventListener("mistral:review-pairing", reopen);
  }, [onNotice]);

  if (!ticket || isDeferred) return null;

  const name = ticket.client_label || clientTypeLabel(ticket.client_type, en);
  const left = Math.max(0, Math.ceil((Date.parse(ticket.expires_at) - now) / 1000));
  const digits = (ticket.code || "").padEnd(6, " ").slice(0, 6).split("");

  const handleClose = () => {
    feedbackStore.clearBanner("pairing-dialog");
    setDismissed((d) => new Set(d).add(ticket.request_id));
    setForcedOpen((d) => {
      const next = new Set(d);
      next.delete(ticket.request_id);
      return next;
    });
    onNotice?.({ requestId: ticket.request_id, name, code: ticket.code, mode: "dismissed" });
  };

  const decide = async (approve: boolean) => {
    feedbackStore.clearBanner("pairing-dialog");
    setBusy(approve ? "approve" : "reject");
    try {
      await api(`/api/v1/extension/pair/${approve ? "approve" : "reject"}`, { request_id: ticket.request_id });
      onNotice?.(null);
      toast(
        approve
          ? ticket.reauthorize
            ? en
              ? `${name} is reauthorized; its old token no longer works.`
              : `已重新授权 ${name}，旧 Token 已失效。`
            : en
              ? `${name} is connected.`
              : `已允许 ${name} 连接。`
          : en
            ? "Request declined."
            : "已拒绝这个请求。",
        approve ? "success" : "info",
        { dedupeKey: `pairing:${ticket.request_id}` },
      );
      await onDecided();
    } catch (err) {
      feedbackStore.reportError("pairing-dialog", err, lang);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog
      open
      title={pairingDialogTitle(ticket.reauthorize, en)}
      labelledById={`pair-${ticket.request_id}`}
      onClose={handleClose}
    >
      <div class="pair-dialog">
        <FeedbackBanner scope="pairing-dialog" lang={lang} inline />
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
            {pairingApproveLabel(ticket.reauthorize, en)}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
