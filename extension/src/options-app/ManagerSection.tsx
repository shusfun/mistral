import { useEffect, useRef, useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconExternalLink,
  IconRefresh,
  IconServer,
  SettingGroup,
  SettingRow,
  TextInput,
  confirmAction,
  feedbackStore,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import type { ManagerRoute, ShowManagerResult } from "../manager-client";
import { DEFAULT_LOCAL_URL } from "../types";
import { resolvePageError } from "../inpage/errors-lite";
import {
  classifyPairingPollError,
  computeCooldownSeconds,
  formatRouteReason,
} from "./format-labels";
import {
  PairCode,
  SkeletonLines,
  StatusDot,
  type StatusTone,
} from "../ui/status";
import { runTracedUiOp, scopedRpc } from "./rpc";
import type { ManagerConnectionStatus, SettingsView } from "./types";

const POLL_TRACE = {
  traceId: "00000000000000000000000000000001",
  operationId: "0000000000000001",
  spanId: "0000000000000001",
};

const PAIR_POLL_INTERVAL_MS = 1500;
const PAIR_POLL_MAX_ERRORS = 5;
const PAIR_POLL_DEFAULT_TIMEOUT_MS = 120_000;

type Phase =
  | "checking"
  | "offline"
  | "updating"
  | "incompatible"
  | "unpaired"
  | "pairing"
  | "rejected"
  | "expired"
  | "failed"
  | "connection-error"
  | "paired";

function phaseOf(
  status: ManagerConnectionStatus | null,
  pairing: unknown,
  pairOutcome: "rejected" | "expired" | "failed" | null,
): Phase {
  if (!status) return "checking";
  if (!status.reachable) return "offline";
  if (status.updating) return "updating";
  if (status.compatible === false) return "incompatible";
  if (status.paired && status.connectionError) return "connection-error";
  if (status.paired) return "paired";
  if (pairing) return "pairing";
  if (pairOutcome === "rejected") return "rejected";
  if (pairOutcome === "expired") return "expired";
  if (pairOutcome === "failed") return "failed";
  return "unpaired";
}

function routeStateText(state: string, en: boolean): [StatusTone, string] {
  switch (state) {
    case "ok":
      return ["ok", en ? "Ready" : "可用"];
    case "cooldown":
      return ["warning", en ? "Cooling down" : "冷却中"];
    case "half_open":
      return ["warning", en ? "Waiting to retry" : "等待重试"];
    case "failed":
      return ["error", en ? "Needs attention" : "需处理"];
    case "disabled":
      return ["idle", en ? "Disabled" : "已停用"];
    default:
      return ["idle", en ? "Unknown" : "未知"];
  }
}

function kindText(kind: string, en: boolean) {
  if (kind === "local") return en ? "Local" : "本地";
  if (kind === "deepl") return "DeepL";
  return en ? "LLM" : "大模型";
}

export function ManagerSection({
  config,
  onSavedConfig,
  lang,
}: {
  config: SettingsView;
  onSavedConfig: (next: SettingsView) => void;
  lang: UiLang;
}) {
  const store = useFeedbackStore();
  const en = lang === "en";

  const [localUrl, setLocalUrl] = useState(config.localUrl);
  const [status, setStatus] = useState<ManagerConnectionStatus | null>(null);
  const [pairing, setPairing] = useState<{
    requestId: string;
    code: string;
  } | null>(null);
  const [pairOutcome, setPairOutcome] = useState<
    "rejected" | "expired" | "failed" | null
  >(null);
  const [pairErrorMsg, setPairErrorMsg] = useState<string | null>(null);
  const [pollWarning, setPollWarning] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const pollTimerRef = useRef<number | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollGenRef = useRef(0);

  const stopPolling = (notifyCancel = false) => {
    pollGenRef.current++;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (pollAbortRef.current) {
      pollAbortRef.current.abort();
      pollAbortRef.current = null;
    }
    if (notifyCancel && pairing?.requestId) {
      void scopedRpc(POLL_TRACE)
        .send("PAIR_CANCEL", { requestId: pairing.requestId })
        .catch(() => {});
    }
    setPollWarning(null);
  };

  const refreshStatus = async (overrideUrl?: string) => {
    const s = await runTracedUiOp("manager-status", (t) =>
      scopedRpc(t).send<ManagerConnectionStatus>("MANAGER_STATUS", {
        config: { localUrl: overrideUrl ?? localUrl },
      }),
    );
    setStatus(s);
    if (s.paired) {
      setPairing(null);
      setPairOutcome(null);
      setPairErrorMsg(null);
      stopPolling(false);
    }
    return s;
  };

  useEffect(() => {
    setLocalUrl(config.localUrl);
  }, [config.localUrl]);

  useEffect(() => {
    void runTracked({ key: "mgr:status", scope: "manager", lang }, () =>
      refreshStatus(config.localUrl),
    );
    return () => stopPolling();
  }, []);

  const recheck = () =>
    void runTracked({ key: "mgr:status", scope: "manager", lang }, () =>
      refreshStatus(),
    );

  const handleSaveEndpoint = () =>
    runTracked({ key: "mgr:save", scope: "manager", lang }, async () => {
      await runTracedUiOp("manager-save", async (t) => {
        const rpc = scopedRpc(t);
        await rpc.send("SAVE", { config: { localUrl } });
        onSavedConfig(await rpc.send<SettingsView>("PRIVATE"));
      });
      await refreshStatus(localUrl);
      toast(
        en ? "Manager loopback address saved." : "本地管理器回环地址已保存。",
        "success",
      );
    });

  const handleStartPairing = () =>
    runTracked({ key: "mgr:pair", scope: "manager", lang }, async () => {
      stopPolling(true);
      setPairOutcome(null);
      setPairErrorMsg(null);
      setPollWarning(null);
      const targetUrl = localUrl;
      const started = await runTracedUiOp("pair-request", (t) =>
        scopedRpc(t).send<{
          requestId: string;
          code: string;
          expiresAt?: string;
        }>("PAIR_REQUEST", {
          config: { localUrl: targetUrl },
        }),
      );
      const myGen = ++pollGenRef.current;
      const ac = new AbortController();
      pollAbortRef.current = ac;
      setPairing({ requestId: started.requestId, code: started.code });

      const parsedExpiry = started.expiresAt ? Date.parse(started.expiresAt) : NaN;
      const deadline = Number.isFinite(parsedExpiry)
        ? parsedExpiry
        : Date.now() + PAIR_POLL_DEFAULT_TIMEOUT_MS;
      let consecutiveErrors = 0;

      const scheduleNext = () => {
        if (pollGenRef.current !== myGen || ac.signal.aborted) return;
        pollTimerRef.current = window.setTimeout(() => {
          void pollOnce();
        }, PAIR_POLL_INTERVAL_MS);
      };

      const pollOnce = async () => {
        if (pollGenRef.current !== myGen || ac.signal.aborted) return;
        if (Date.now() >= deadline) {
          stopPolling(true);
          setPairing(null);
          setPairErrorMsg(null);
          setPairOutcome("expired");
          return;
        }
        try {
          const poll = await scopedRpc(POLL_TRACE).send<{
            status: string;
            apiVersion?: number;
          }>(
            "PAIR_POLL",
            {
              requestId: started.requestId,
              config: { localUrl: targetUrl },
            },
            { signal: ac.signal, timeoutMs: 10000 },
          );
          if (pollGenRef.current !== myGen || ac.signal.aborted) return;
          consecutiveErrors = 0;
          setPollWarning(null);

          if (poll.status === "approved") {
            stopPolling(false);
            setPairing(null);
            setPairOutcome(null);
            onSavedConfig(
              await scopedRpc(POLL_TRACE).send<SettingsView>("PRIVATE"),
            );
            await refreshStatus(targetUrl);
            toast(
              en
                ? "Paired with mistral successfully."
                : "已与 mistral 完成配对。",
              "success",
            );
            return;
          }
          if (poll.status === "rejected") {
            stopPolling(false);
            setPairing(null);
            setPairOutcome("rejected");
            return;
          }
          if (poll.status === "expired") {
            stopPolling(false);
            setPairing(null);
            setPairOutcome("expired");
            return;
          }
          if (poll.status === "cancelled") {
            stopPolling(false);
            setPairing(null);
            return;
          }
          scheduleNext();
        } catch (err) {
          if (pollGenRef.current !== myGen || ac.signal.aborted) return;
          const classified = classifyPairingPollError(err);
          const resolved = resolvePageError(err, lang);
          if (classified.stop) {
            stopPolling(false);
            setPairing(null);
            setPairErrorMsg(resolved.message);
            setPairOutcome(classified.outcome);
            return;
          }
          consecutiveErrors++;
          if (consecutiveErrors >= PAIR_POLL_MAX_ERRORS) {
            stopPolling(true);
            setPairing(null);
            setPairErrorMsg(
              en
                ? `Pairing poll stopped after ${PAIR_POLL_MAX_ERRORS} failures: ${resolved.message}`
                : `连续 ${PAIR_POLL_MAX_ERRORS} 次查询配对状态失败：${resolved.message}`,
            );
            setPairOutcome("failed");
            return;
          }
          setPollWarning(
            en
              ? `Temporary error (${consecutiveErrors}/${PAIR_POLL_MAX_ERRORS}): ${resolved.message}`
              : `查询暂遇异常（${consecutiveErrors}/${PAIR_POLL_MAX_ERRORS}）：${resolved.message}`,
          );
          scheduleNext();
        }
      };

      scheduleNext();
    });

  const cancelPairing = () => {
    stopPolling(true);
    setPairing(null);
  };

  const handleUnpair = async () => {
    const ok = await confirmAction({
      title: en ? "Unpair from mistral?" : "解除与 mistral 的配对？",
      message: en
        ? "Qingyi will remove the saved extension token. You will need to pair again to translate."
        : "将清除本机保存的扩展配对令牌，之后需要重新配对才能继续翻译。",
      danger: true,
      lang,
    });
    if (!ok) return;
    await runTracked({ key: "mgr:unpair", scope: "manager", lang }, async () => {
      await runTracedUiOp("unpair", async (t) => {
        const rpc = scopedRpc(t);
        await rpc.send("UNPAIR");
        onSavedConfig(await rpc.send<SettingsView>("PRIVATE"));
      });
      await refreshStatus();
      toast(en ? "Unpaired from mistral." : "已解除配对。", "info");
    });
  };

  const openManagerRoute = (route = "") =>
    runTracked(
      { key: `mgr:open:${route || "root"}`, scope: "manager", lang },
      async () => {
        const res = await runTracedUiOp("open-manager", (t) =>
          scopedRpc(t).send<ShowManagerResult>("OPEN_MANAGER", { route }),
        );
        if (res && res.ok === false) {
          const code = res.errorCode || "manager_window_unavailable";
          feedbackStore.setBanner("manager", {
            tone: "error",
            message: resolvePageError(code, lang).message,
            autoDismissMs: 0,
          });
          return;
        }
        if (res?.opened === "browser") {
          toast(
            en
              ? "Opened mistral in a browser tab."
              : "已在浏览器新标签页打开 mistral。",
            "info",
            { dedupeKey: "open-manager-browser" },
          );
        }
      },
    );

  const phase = phaseOf(status, pairing, pairOutcome);
  const routes: ManagerRoute[] = status?.routes || [];

  const hasActiveCooldown =
    phase === "paired" &&
    routes.some(
      (r) => r.state === "cooldown" && (computeCooldownSeconds(r.until, nowMs) ?? 0) > 0,
    );

  useEffect(() => {
    if (!hasActiveCooldown) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasActiveCooldown]);

  const statusLine: Record<Phase, [StatusTone, string]> = {
    checking: ["idle", en ? "Checking…" : "正在检测…"],
    offline: ["error", en ? "Not running" : "未运行"],
    updating: ["warning", en ? "Updating" : "正在更新"],
    incompatible: ["warning", en ? "Version mismatch" : "版本不兼容"],
    unpaired: ["warning", en ? "Not paired" : "待配对"],
    pairing: ["pending", en ? "Waiting for approval" : "等待确认"],
    rejected: ["error", en ? "Rejected" : "已拒绝"],
    expired: ["warning", en ? "Expired" : "已过期"],
    failed: ["error", en ? "Pairing failed" : "配对失败"],
    "connection-error": ["error", en ? "Connection error" : "连接异常"],
    paired: ["ok", en ? "Paired" : "已配对"],
  };
  const [tone, toneText] = statusLine[phase];

  const primary =
    phase === "offline" || phase === "connection-error" ? (
      <Button
        size="sm"
        variant="primary"
        icon={<IconRefresh size={14} />}
        busy={store.isBusy("mgr:status")}
        onClick={recheck}
      >
        {en ? "Retry" : phase === "offline" ? "重新检测" : "重试连接"}
      </Button>
    ) : phase === "unpaired" ||
      phase === "rejected" ||
      phase === "expired" ||
      phase === "failed" ? (
      <Button
        size="sm"
        variant="primary"
        icon={<IconServer size={14} />}
        busy={store.isBusy("mgr:pair")}
        onClick={handleStartPairing}
      >
        {phase === "unpaired"
          ? en
            ? "Pair with mistral"
            : "开始配对"
          : en
            ? "Pair again"
            : "重新配对"}
      </Button>
    ) : phase === "pairing" ? (
      <Button size="sm" onClick={cancelPairing}>
        {en ? "Cancel" : "取消配对"}
      </Button>
    ) : phase === "paired" || phase === "incompatible" ? (
      <Button
        size="sm"
        variant={phase === "incompatible" ? "primary" : undefined}
        icon={<IconExternalLink size={14} />}
        busy={store.isBusy("mgr:open:root")}
        onClick={() => void openManagerRoute("")}
      >
        {en ? "Open mistral" : "打开 mistral"}
      </Button>
    ) : null;

  return (
    <section class="page">
      <FeedbackBanner scope="manager" lang={lang} />

      <SettingGroup title={en ? "Connection" : "连接"}>
        <div class="qy-conn">
          <div class="qy-conn-top">
            <span class="qy-conn-tile" aria-hidden="true">
              <IconServer size={20} />
            </span>
            <div class="qy-conn-title">
              <span class="qy-conn-name">mistral</span>
              <span class="qy-conn-line">
                <StatusDot tone={tone}>{toneText}</StatusDot>
                {status?.managerVersion ? (
                  <span class="qy-mono">v{status.managerVersion}</span>
                ) : null}
                <span class="qy-mono">
                  {config.localUrl.replace(/^https?:\/\//, "")}
                </span>
              </span>
            </div>
            <div class="qy-conn-actions">
              {phase !== "offline" && phase !== "checking" ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<IconRefresh size={14} />}
                  busy={store.isBusy("mgr:status")}
                  onClick={recheck}
                  aria-label={en ? "Refresh status" : "刷新状态"}
                  title={en ? "Refresh status" : "刷新状态"}
                />
              ) : null}
              {phase === "paired" || phase === "connection-error" ? (
                <Button
                  size="sm"
                  variant="ghost"
                  busy={store.isBusy("mgr:unpair")}
                  onClick={() => void handleUnpair()}
                >
                  {en ? "Unpair" : "解除配对"}
                </Button>
              ) : null}
              {primary}
            </div>
          </div>

          {phase === "checking" ? (
            <div class="qy-conn-body">
              <SkeletonLines widths={[72, 48]} />
            </div>
          ) : phase === "offline" ? (
            <div class="qy-conn-body">
              <p>
                {en
                  ? "mistral isn't running on this computer. Start the desktop app, then check again."
                  : "没有在本机检测到 mistral。启动桌面端后点「重新检测」即可。"}
              </p>
            </div>
          ) : phase === "updating" ? (
            <div class="qy-conn-body">
              <p>
                {en
                  ? "mistral is installing an update and will reconnect by itself in a few seconds."
                  : "mistral 正在安装更新，几秒后会自动恢复连接。"}
              </p>
            </div>
          ) : phase === "incompatible" ? (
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
                <span>
                  {status?.incompatibleReason === "extension_too_old"
                    ? en
                      ? "Reinstall the extension from mistral's Connection page so both sides speak the same API."
                      : "请在 mistral 的「连接」页重新安装扩展，让两边使用同一版接口。"
                    : en
                      ? `It reports client API v${status?.apiVersion ?? 0}; Qingyi needs v1 or later. Update mistral, then refresh.`
                      : `它提供的接口版本是 v${status?.apiVersion ?? 0}，轻译需要 v1 及以上。请先更新 mistral，再刷新状态。`}
                </span>
              </div>
            </div>
          ) : phase === "unpaired" ? (
            <div class="qy-conn-body">
              <p>
                {en
                  ? "Pair once and Qingyi sends page text to mistral, sharing its cache, dictionaries and route order."
                  : "配对一次后，轻译会把网页文字交给 mistral 翻译，并共用它的缓存、词库和路由顺序。"}
              </p>
            </div>
          ) : phase === "rejected" ? (
            <div class="qy-conn-body">
              <div class="qy-callout" data-tone="error">
                <span class="qy-callout-title">
                  {en ? "Pairing request declined" : "配对请求已被拒绝"}
                </span>
                <span>
                  {en
                    ? "The request was declined in mistral. Click 'Pair again' whenever you're ready."
                    : "mistral 窗口拒绝了本次连接请求，如需使用请点击「重新配对」。"}
                </span>
              </div>
            </div>
          ) : phase === "expired" ? (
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
          ) : phase === "failed" ? (
            <div class="qy-conn-body">
              <div class="qy-callout" data-tone="error">
                <span class="qy-callout-title">
                  {en ? "Pairing failed" : "配对未能完成"}
                </span>
                <span>
                  {pairErrorMsg ||
                    (en
                      ? "Please start a new pairing request."
                      : "请重新发起配对。")}
                </span>
              </div>
            </div>
          ) : phase === "connection-error" ? (
            <div class="qy-conn-body">
              <div class="qy-callout" data-tone="error">
                <span class="qy-callout-title">
                  {en ? "Paired, but heartbeat failed" : "已配对，但连接状态异常"}
                </span>
                <span>
                  {resolvePageError(status?.connectionError || "NETWORK_OR_RESPONSE_ERROR", lang).message}
                </span>
              </div>
            </div>
          ) : phase === "pairing" && pairing ? (
            <div class="qy-conn-body">
              <div class="qy-pair">
                <PairCode
                  code={pairing.code}
                  label={en ? "Pairing code" : "核对码"}
                />
                <div class="qy-pair-hint">
                  <strong>
                    {en
                      ? "Approve in the mistral window"
                      : "去 mistral 窗口点「允许」"}
                  </strong>
                  <span>
                    {en
                      ? "Check that the window shows the same six digits. This page updates by itself."
                      : "确认窗口里显示的是同样的 6 位数字，允许后这里会自动更新。"}
                  </span>
                  {pollWarning ? (
                    <span style={{ color: "var(--color-warning)" }}>
                      {pollWarning}
                    </span>
                  ) : null}
                  <div>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<IconExternalLink size={13} />}
                      onClick={() => void openManagerRoute("")}
                    >
                      {en ? "Bring mistral to front" : "重新唤起 mistral 窗口"}
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </SettingGroup>

      {phase === "paired" ? (
        <SettingGroup
          title={en ? "Translation routes" : "翻译路由"}
          description={
            en
              ? "mistral tries these in order and moves on when one is unavailable."
              : "mistral 按顺序尝试，前一个不可用时自动轮到下一个。"
          }
          actions={
            routes.length ? (
              <Button
                size="sm"
                variant="ghost"
                icon={<IconExternalLink size={13} />}
                onClick={() => void openManagerRoute("channels")}
              >
                {en ? "Adjust in mistral" : "在 mistral 中调整"}
              </Button>
            ) : null
          }
        >
          {routes.length ? (
            <ol class="qy-routes">
              {routes.map((r, i) => {
                const [rt, rtext] = routeStateText(String(r.state), en);
                const reason = formatRouteReason(r, lang, nowMs);
                return (
                  <li key={r.id} class="qy-route" data-state={r.state}>
                    <span class="qy-route-index">{i + 1}</span>
                    <div class="qy-route-main">
                      <span class="qy-route-name">
                        <span>{r.label}</span>
                        <span class="qy-kind">{kindText(r.kind, en)}</span>
                      </span>
                      {reason.text ? (
                        <span
                          class="qy-route-reason"
                          data-tone={
                            r.state === "failed"
                              ? "error"
                              : r.state === "cooldown" || r.state === "half_open"
                                ? "warning"
                                : "muted"
                          }
                          title={reason.tooltip}
                        >
                          {reason.text}
                        </span>
                      ) : null}
                    </div>
                    <span
                      class="qy-mono"
                      title={reason.tooltip || r.model || ""}
                    >
                      {r.model || "—"}
                    </span>
                    <StatusDot tone={rt}>{rtext}</StatusDot>
                  </li>
                );
              })}
            </ol>
          ) : (
            <div class="qy-empty">
              <p>
                {en
                  ? "No translation route yet. Add the local model or a cloud channel in mistral."
                  : "还没有可用的翻译路由，先在 mistral 里部署本地模型或添加云端渠道。"}
              </p>
              <Button
                size="sm"
                variant="primary"
                icon={<IconExternalLink size={14} />}
                onClick={() => void openManagerRoute("channels")}
              >
                {en ? "Set up in mistral" : "去 mistral 配置"}
              </Button>
            </div>
          )}
        </SettingGroup>
      ) : null}

      <SettingGroup
        title={en ? "Managed in mistral" : "在 mistral 中管理"}
        description={
          phase === "offline"
            ? en
              ? "Start mistral first to open these pages."
              : "请先启动 mistral，再打开以下管理页。"
            : undefined
        }
      >
        <SettingRow
          title={
            en ? "Models, channels and route order" : "模型、渠道与路由顺序"
          }
          description={
            en
              ? "Local deployments, cloud channels and keys, route order."
              : "本地模型部署、云端渠道与密钥、路由顺序。"
          }
        >
          <Button
            size="sm"
            disabled={phase === "offline"}
            icon={<IconExternalLink size={13} />}
            onClick={() => void openManagerRoute("channels")}
          >
            {en ? "Open" : "打开"}
          </Button>
        </SettingRow>
        <SettingRow
          title={
            en ? "Dictionaries, revisions and cache" : "词库、修订与翻译缓存"
          }
          description={
            en
              ? "Shared across sites: dictionary packs, your revisions, cached translations."
              : "跨网站共用：离线词库包、你的修订、已缓存的译文。"
          }
        >
          <Button
            size="sm"
            disabled={phase === "offline"}
            icon={<IconExternalLink size={13} />}
            onClick={() => void openManagerRoute("cache")}
          >
            {en ? "Open" : "打开"}
          </Button>
        </SettingRow>
        <SettingRow
          title={en ? "Loopback address" : "本机回环地址"}
          description={
            en
              ? "Only change this if mistral runs on another port."
              : "仅当 mistral 换了端口时才需要修改。"
          }
          controlWidth="wide"
        >
          <TextInput
            value={localUrl}
            onValueInput={(v) => setLocalUrl(v)}
            placeholder={DEFAULT_LOCAL_URL}
          />
          {localUrl.trim() !== config.localUrl ? (
            <Button
              size="sm"
              variant="primary"
              busy={store.isBusy("mgr:save")}
              onClick={handleSaveEndpoint}
            >
              {en ? "Save" : "保存"}
            </Button>
          ) : null}
        </SettingRow>
      </SettingGroup>
    </section>
  );
}
