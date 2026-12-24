import { useEffect, useRef, useState } from "preact/hooks";
import {
  Badge,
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
import { runTracedUiOp, scopedRpc } from "./rpc";
import type { ManagerConnectionStatus, SettingsView } from "./types";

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
          const poll = await scopedRpc({
            traceId: "00000000000000000000000000000001",
            operationId: "0000000000000001",
            spanId: "0000000000000001",
          }).send<{ status: string }>("PAIR_POLL", {
            requestId: started.requestId,
          });
          if (poll.status === "approved") {
            stopPolling();
            setPairing(null);
            await refreshStatus(localUrl);
            onSavedConfig(
              await scopedRpc({
                traceId: "00000000000000000000000000000001",
                operationId: "0000000000000001",
                spanId: "0000000000000001",
              }).send<SettingsView>("PRIVATE"),
            );
            toast(
              en
                ? "Paired with mistral successfully."
                : "已与 mistral 管理器完成配对。",
              "success",
            );
          } else if (poll.status === "rejected" || poll.status === "expired") {
            stopPolling();
            setPairing(null);
            feedbackStore.reportError("manager", new Error("PAIRING_REJECTED"), lang);
          }
        } catch {
          // ignore transient poll hiccup
        }
      }, 1500);
    });

  const openManagerRoute = (route = "") =>
    runTracked(
      { key: `mgr:open:${route || "root"}`, scope: "manager", lang },
      async () => {
        await runTracedUiOp("open-manager", (t) =>
          scopedRpc(t).send("OPEN_MANAGER", { route }),
        );
      },
    );

  const routingLabel = (r?: string) => {
    if (r === "local-only") return en ? "Local only" : "仅本地模型";
    if (r === "cloud-only") return en ? "Cloud only" : "仅云端服务";
    return en ? "Local first (viewport cloud fast-path)" : "本地优先（冷启动视口先走云端）";
  };

  return (
    <section class="page panel">
      <FeedbackBanner scope="manager" lang={lang} />

      <SettingGroup
        title={en ? "mistral Local Service (Berth)" : "mistral 本地服务连接（Berth 托管）"}
        actions={
          <div class="actions" style={{ margin: 0 }}>
            <Button
              size="sm"
              icon={<IconRefresh size={13} />}
              busy={store.isBusy("mgr:status")}
              onClick={() =>
                void runTracked(
                  { key: "mgr:status", scope: "manager", lang },
                  () => refreshStatus(),
                )
              }
            >
              {en ? "Refresh" : "刷新状态"}
            </Button>
            {!status?.paired && status?.reachable && !status?.updating ? (
              <Button
                size="sm"
                variant="primary"
                icon={<IconServer size={13} />}
                busy={store.isBusy("mgr:pair")}
                onClick={handleStartPairing}
              >
                {en ? "Pair with mistral" : "与管理器配对"}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                icon={<IconExternalLink size={13} />}
                busy={store.isBusy("mgr:open:root")}
                onClick={() => void openManagerRoute("")}
              >
                {en ? "Open mistral" : "打开 mistral 管理器"}
              </Button>
            )}
          </div>
        }
      >
        <SettingRow
          title={en ? "Connection status" : "连接与配对状态"}
          description={
            !status
              ? en
                ? "Checking loopback connection…"
                : "正在检查本机回环连接…"
              : !status.reachable
                ? en
                  ? "mistral is unavailable. Confirm Berth is running."
                  : "未检测到 mistral 服务，请确认 Berth 正在运行。"
                : status.updating
                  ? en
                    ? "mistral is applying an update and restarting."
                    : "服务正在安装更新并重启。"
                  : status.paired
                    ? `${en ? "Active routing" : "当前路由"}：${routingLabel(status.routing)}`
                    : en
                      ? "Click 'Pair with mistral' and approve in the mistral console."
                      : "点击「与管理器配对」，在打开的 mistral 管理页中点「允许连接」即可。"
          }
        >
          {!status ? (
            <Badge tone="neutral">{en ? "Checking" : "检测中"}</Badge>
          ) : !status.reachable ? (
            <Badge tone="error">{en ? "Offline" : "管理器未运行"}</Badge>
          ) : status.updating ? (
            <Badge tone="warning">{en ? "Updating" : "更新重启中"}</Badge>
          ) : status.paired ? (
            <Badge tone="success">
              {en
                ? `Paired · ${status.managerVersion || ""}`
                : `已配对 · ${status.managerVersion || ""}`}
            </Badge>
          ) : (
            <Badge tone="warning">{en ? "Unpaired" : "待配对"}</Badge>
          )}
        </SettingRow>

        {pairing ? (
          <SettingRow
            title={
              en
                ? `Waiting for approval · Code ${pairing.code}`
                : `等待管理器确认 · 核对码 ${pairing.code}`
            }
            description={
              en
                ? "Approve the connection request with this code in the mistral console."
                : "请在 mistral 管理页核对该 6 位数字并点击「允许连接」，配对完成后将自动生效。"
            }
          >
            <Badge tone="info">{pairing.code}</Badge>
          </SettingRow>
        ) : null}

        <SettingRow
          title={en ? "Loopback endpoint" : "本机回环地址"}
          controlWidth="wide"
        >
          <div class="actions" style={{ margin: 0, width: "100%" }}>
            <div style={{ flex: 1 }}>
              <TextInput
                value={localUrl}
                onValueInput={(v) => setLocalUrl(v)}
                placeholder="http://127.0.0.1:19820"
              />
            </div>
            {localUrl.trim() !== config.localUrl ? (
              <Button
                size="sm"
                busy={store.isBusy("mgr:save")}
                onClick={handleSaveEndpoint}
              >
                {en ? "Save" : "保存"}
              </Button>
            ) : null}
          </div>
        </SettingRow>
      </SettingGroup>

      <SettingGroup
        title={
          en
            ? "Managed in mistral Console"
            : "统一在 mistral 管理器中配置"
        }
      >
        <SettingRow
          title={en ? "Translation services & daily quota" : "翻译服务、云端接口与每日上限"}
          description={
            en
              ? "Local deployments, OpenAI / DeepL keys, routing policy, and daily limits."
              : "本地模型并发部署、云端 Chat / DeepL 密钥、路由策略与每日限额。"
          }
        >
          <Button
            size="sm"
            icon={<IconExternalLink size={13} />}
            onClick={() => void openManagerRoute("updates")}
          >
            {en ? "Configure Services" : "前往服务设置"}
          </Button>
        </SettingRow>

        <SettingRow
          title={en ? "Dictionaries, revisions & translation cache" : "词库包、用户修订与翻译缓存"}
          description={
            en
              ? "SQLite cross-site cache, qingyi-pack-v1 dictionary packs, and revision history."
              : "跨网站模型缓存、qingyi-pack-v1 离线词库包导入回滚与用户修订管理。"
          }
        >
          <Button
            size="sm"
            icon={<IconExternalLink size={13} />}
            onClick={() => void openManagerRoute("connection")}
          >
            {en ? "Manage Data" : "前往词库与缓存"}
          </Button>
        </SettingRow>
      </SettingGroup>
    </section>
  );
}
