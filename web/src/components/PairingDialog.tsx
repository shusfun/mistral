// 配对审批弹窗：显示申请程序信息、核对码与风险提示，重新授权时明确说明旧凭证立即失效。
import { Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  Button,
  Dialog,
  FeedbackBanner,
  IconCheck,
  IconCopy,
  feedbackStore,
  toast,
} from "@shared/design-system";
import { api } from "../api";
import type { ClientPairingTicket, ClientType } from "../llm-types";
import { isEditableElementFocused } from "../nav-badges";
import { IconMonitor, IconPuzzle } from "../ui/icons";
import { FaultBanner } from "../ui/fault-banner";
import { StatusText } from "../ui/status-text";
import {
  pairingApproveLabel,
  pairingClientMeta,
  pairingClientTypeLabel,
  pairingCodeHint,
  pairingDialogTitle,
  pairingFacts,
  pairingReauthorizeNote,
  pairingRisk,
} from "../pairing-copy";
import "../pages/connection/pairing-dialog.css";

export function clientTypeLabel(type: ClientType | undefined, en: boolean) {
  return pairingClientTypeLabel(type, en);
}

/** 在目录分隔符后插入 wbr，让长目录仅在分隔符后断行。 */
function renderBreakableDir(dir: string) {
  const parts = dir.split(/([\\/])/);
  return parts.map((part, idx) =>
    part === "\\" || part === "/" ? (
      <Fragment key={idx}>
        {part}
        <wbr />
      </Fragment>
    ) : (
      <Fragment key={idx}>{part}</Fragment>
    ),
  );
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
  const [copiedId, setCopiedId] = useState(false);
  const [now, setNow] = useState(Date.now());
  const seenRef = useRef<Set<string>>(new Set());
  const blurTimerRef = useRef<number | undefined>(undefined);
  const copyTimerRef = useRef<number | undefined>(undefined);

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

  useEffect(() => {
    setCopiedId(false);
    return () => {
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = undefined;
      }
    };
  }, [ticket?.request_id]);

  if (!ticket || isDeferred) return null;

  const name = ticket.client_label || clientTypeLabel(ticket.client_type, en);
  const clientId = (ticket.client_id || ticket.extension_id || "").trim();
  const clientMeta = pairingClientMeta(ticket, en);
  const left = Math.max(0, Math.ceil((Date.parse(ticket.expires_at) - now) / 1000));
  const digits = (ticket.code || "").padEnd(6, " ").slice(0, 6).split("");
  const risk = pairingRisk(ticket, en);
  const facts = pairingFacts(ticket, en);

  const handleCopyClientId = async () => {
    if (!clientId) return;
    try {
      await navigator.clipboard.writeText(clientId);
      setCopiedId(true);
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = undefined;
        setCopiedId(false);
      }, 1500);
    } catch {
      toast(en ? "Failed to copy client ID." : "复制客户端 ID 失败。", "info");
    }
  };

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
              ? `${name} is reauthorized; its old credential no longer works.`
              : `已重新授权 ${name}，旧凭证已失效。`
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
        {risk.warn ? (
          <FaultBanner
            tone="attention"
            reason={en ? "Please verify this requester carefully" : "请仔细核对申请程序"}
            impact={risk.reasons.join(en ? " " : " ")}
            lang={lang}
          />
        ) : null}
        <div class="pair-client">
          <span class="pair-client-icon">
            <ClientIcon type={ticket.client_type} size={24} />
          </span>
          <div class="pair-client-name">{name}</div>
          <div class="pair-client-meta">
            <span>{clientMeta}</span>
            {clientId ? (
              <Button
                size="sm"
                variant="ghost"
                class="pair-copy-id-btn"
                aria-label={en ? "Copy client ID" : "复制客户端 ID"}
                title={en ? `Copy client ID: ${clientId}` : `复制客户端 ID：${clientId}`}
                icon={copiedId ? <IconCheck size={13} /> : <IconCopy size={13} />}
                onClick={() => void handleCopyClientId()}
              />
            ) : null}
          </div>
        </div>
        {ticket.reauthorize ? (
          <p class="pair-reauth-note">{pairingReauthorizeNote(ticket.previous_last_used_at, en, now)}</p>
        ) : null}
        <dl class="pair-requester">
          {facts.map((fact) => (
            <Fragment key={fact.key}>
              <dt>{fact.label}</dt>
              {fact.key === "program" ? (
                fact.file ? (
                  <dd class="ui-mono pair-path">
                    {fact.dir ? <span class="pair-path-dir">{renderBreakableDir(fact.dir)}</span> : null}
                    <span class="pair-path-file">{fact.file}</span>
                  </dd>
                ) : (
                  <dd class="ui-mono conn-break">{fact.value}</dd>
                )
              ) : fact.key === "signer" && fact.signerStatus ? (
                <dd class="pair-signer-cell">
                  <span>{fact.value}</span>
                  <StatusText state={fact.signerStatus.state} label={fact.signerStatus.text} lang={lang} />
                </dd>
              ) : (
                <dd class="ui-mono conn-break">{fact.value}</dd>
              )}
            </Fragment>
          ))}
        </dl>
        <div>
          <div class="pair-code" aria-label={en ? `Verification code ${ticket.code}` : `核对码 ${ticket.code}`} role="img">
            {digits.map((d, i) => (
              <span key={i} aria-hidden="true">
                {d}
              </span>
            ))}
          </div>
          <p class="pair-hint">
            {pairingCodeHint(en)}
            {left > 0 ? (en ? ` Expires in ${left}s.` : ` ${left} 秒后过期。`) : en ? " This request has expired." : " 请求已过期。"}
          </p>
        </div>
        <div class="pair-actions">
          <Button variant="secondary" busy={busy === "reject"} disabled={Boolean(busy)} onClick={() => void decide(false)}>
            {en ? "Decline" : "拒绝"}
          </Button>
          <Button
            variant={risk.warn ? "secondary" : "primary"}
            busy={busy === "approve"}
            disabled={Boolean(busy) || left === 0}
            onClick={() => void decide(true)}
          >
            {pairingApproveLabel(ticket.reauthorize, en)}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
