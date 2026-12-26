import { useEffect, useRef, useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconExternalLink,
  IconRefresh,
  IconServer,
  SettingGroup,
  confirmAction,
  feedbackStore,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import type { ManagerRoute, ShowManagerResult } from "../manager-client";
import { resolvePageError } from "../inpage/errors-lite";
import {
  classifyPairingPollError,
  computeCooldownSeconds,
} from "./format-labels";
import { StatusDot } from "../ui/status";
import { runTracedUiOp, scopedRpc } from "./rpc";
import { ManagerActionsGroup } from "./ManagerActionsGroup";
import { ManagerConnectionBody } from "./ManagerConnectionBody";
import { ManagerRoutesGroup } from "./ManagerRoutesGroup";
import {
  MANAGER_GROUP_TITLE,
  formatManagerVersion,
  phaseOf,
  statusToneLabel,
  type PairOutcome,
} from "./manager-status";
import type { ManagerConnectionStatus, SettingsView } from "./types";

const POLL_TRACE = {
  traceId: "00000000000000000000000000000001",
  operationId: "0000000000000001",
  spanId: "0000000000000001",
};

const PAIR_POLL_INTERVAL_MS = 1500;
const PAIR_POLL_MAX_ERRORS = 5;
const PAIR_POLL_DEFAULT_TIMEOUT_MS = 120_000;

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
  const [pairOutcome, setPairOutcome] = useState<PairOutcome>(null);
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
        en ? "Manager loopback address saved." : "mistral 地址已保存。",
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
              en ? "Paired with mistral successfully." : "已与 mistral 完成配对。",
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
      (r) =>
        r.state === "cooldown" &&
        (computeCooldownSeconds(r.until, nowMs) ?? 0) > 0,
    );

  useEffect(() => {
    if (!hasActiveCooldown) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasActiveCooldown]);

  const [tone, toneText] = statusToneLabel(phase, en);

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

      <SettingGroup
        title={en ? MANAGER_GROUP_TITLE.en : MANAGER_GROUP_TITLE.zh}
      >
        <div class="qy-conn">
          <div class="qy-conn-top">
            <span class="qy-conn-tile" aria-hidden="true">
              <IconServer size={20} />
            </span>
            <div class="qy-conn-title">
              <span class="qy-conn-name">mistral</span>
              <span class="qy-conn-line">
                <StatusDot tone={tone}>{toneText}</StatusDot>
                {status?.managerVersion && formatManagerVersion(status.managerVersion) ? (
                  <span class="qy-mono">
                    v{formatManagerVersion(status.managerVersion)}
                  </span>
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

          <ManagerConnectionBody
            phase={phase}
            status={status}
            pairing={pairing}
            pairErrorMsg={pairErrorMsg}
            pollWarning={pollWarning}
            en={en}
            onOpenManager={() => void openManagerRoute("")}
          />
        </div>
      </SettingGroup>

      {phase === "paired" ? (
        <ManagerRoutesGroup
          routes={routes}
          lang={lang}
          nowMs={nowMs}
          onOpenChannels={() => void openManagerRoute("channels")}
        />
      ) : null}

      <ManagerActionsGroup
        offline={phase === "offline"}
        localUrl={localUrl}
        savedLocalUrl={config.localUrl}
        savingEndpoint={store.isBusy("mgr:save")}
        en={en}
        onChangeLocalUrl={setLocalUrl}
        onSaveEndpoint={handleSaveEndpoint}
        onOpenRoute={(route) => void openManagerRoute(route)}
      />
    </section>
  );
}
