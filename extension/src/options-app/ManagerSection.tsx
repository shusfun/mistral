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
  feedbackStore,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import type { ManagerRoute } from "../manager-client";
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

type Phase =
  | "checking"
  | "offline"
  | "updating"
  | "incompatible"
  | "unpaired"
  | "pairing"
  | "paired";

function phaseOf(
  status: ManagerConnectionStatus | null,
  pairing: unknown,
): Phase {
  if (!status) return "checking";
  if (!status.reachable) return "offline";
  if (status.updating) return "updating";
  if (status.compatible === false) return "incompatible";
  if (status.paired) return "paired";
  return pairing ? "pairing" : "unpaired";
}

function routeStateText(state: string, en: boolean): [StatusTone, string] {
  switch (state) {
    case "ok":
      return ["ok", en ? "Ready" : "可用"];
    case "cooldown":
      return ["warning", en ? "Cooling down" : "冷却中"];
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
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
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
      stopPolling();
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
      stopPolling();
      const started = await runTracedUiOp("pair-request", (t) =>
        scopedRpc(t).send<{ requestId: string; code: string }>("PAIR_REQUEST", {
          config: { localUrl },
        }),
      );
      setPairing({ requestId: started.requestId, code: started.code });

      pollTimerRef.current = window.setInterval(async () => {
        try {
          const poll = await scopedRpc(POLL_TRACE).send<{ status: string }>(
            "PAIR_POLL",
            { requestId: started.requestId },
          );
          if (poll.status === "approved") {
            stopPolling();
            setPairing(null);
            await refreshStatus(localUrl);
            onSavedConfig(
              await scopedRpc(POLL_TRACE).send<SettingsView>("PRIVATE"),
            );
            toast(
              en
                ? "Paired with mistral successfully."
                : "已与 mistral 完成配对。",
              "success",
            );
          } else if (poll.status === "rejected" || poll.status === "expired") {
            stopPolling();
            setPairing(null);
            feedbackStore.reportError(
              "manager",
              new Error("PAIRING_REJECTED"),
              lang,
            );
          }
        } catch {
          // ignore transient poll hiccup
        }
      }, 1500);
    });

  const cancelPairing = () => {
    stopPolling();
    setPairing(null);
  };

  const openManagerRoute = (route = "") =>
    runTracked(
      { key: `mgr:open:${route || "root"}`, scope: "manager", lang },
      async () => {
        await runTracedUiOp("open-manager", (t) =>
          scopedRpc(t).send("OPEN_MANAGER", { route }),
        );
      },
    );

  const phase = phaseOf(status, pairing);

  const statusLine: Record<Phase, [StatusTone, string]> = {
    checking: ["idle", en ? "Checking…" : "正在检测…"],
    offline: ["error", en ? "Not running" : "未运行"],
    updating: ["warning", en ? "Updating" : "正在更新"],
    incompatible: ["warning", en ? "Version mismatch" : "版本不兼容"],
    unpaired: ["warning", en ? "Not paired" : "待配对"],
    pairing: ["pending", en ? "Waiting for approval" : "等待确认"],
    paired: ["ok", en ? "Paired" : "已配对"],
  };
  const [tone, toneText] = statusLine[phase];

  const primary =
    phase === "offline" ? (
      <Button
        size="sm"
        variant="primary"
        icon={<IconRefresh size={14} />}
        busy={store.isBusy("mgr:status")}
        onClick={recheck}
      >
        {en ? "Check again" : "重新检测"}
      </Button>
    ) : phase === "unpaired" ? (
      <Button
        size="sm"
        variant="primary"
        icon={<IconServer size={14} />}
        busy={store.isBusy("mgr:pair")}
        onClick={handleStartPairing}
      >
        {en ? "Pair with mistral" : "开始配对"}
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

  const routes: ManagerRoute[] = status?.routes || [];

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
                onClick={() => void openManagerRoute("translate")}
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
                return (
                  <li key={r.id} class="qy-route" data-state={r.state}>
                    <span class="qy-route-index">{i + 1}</span>
                    <span class="qy-route-name">
                      <span>{r.label}</span>
                      <span class="qy-kind">{kindText(r.kind, en)}</span>
                    </span>
                    <span class="qy-mono" title={r.model}>
                      {r.model || (en ? "—" : "—")}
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
                onClick={() => void openManagerRoute("translate")}
              >
                {en ? "Set up in mistral" : "去 mistral 配置"}
              </Button>
            </div>
          )}
        </SettingGroup>
      ) : null}

      <SettingGroup title={en ? "Managed in mistral" : "在 mistral 中管理"}>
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
            icon={<IconExternalLink size={13} />}
            onClick={() => void openManagerRoute("translate")}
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
            icon={<IconExternalLink size={13} />}
            onClick={() => void openManagerRoute("connection")}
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
            placeholder="http://127.0.0.1:19820"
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
