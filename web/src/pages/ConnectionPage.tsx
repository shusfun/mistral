import { useCallback, useEffect, useState } from "preact/hooks";
import { Button, FeedbackBanner } from "@shared/design-system";
import { t, toUiLang, type ManagerLocale } from "../i18n";
import type { StatusResponse } from "../types";
import { PageHeader } from "../ui/primitives";
import { StatusText } from "../ui/status-text";
import { ClientsTab } from "./connection/ClientsTab";
import { LocalApiTab } from "./connection/LocalApiTab";
import "./connection/connection.css";

type ConnectionTab = "clients" | "api";

export function ConnectionPage({
  data,
  locale,
  active = true,
  onRefresh,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  active?: boolean;
  onRefresh: () => Promise<void>;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const [tab, setTab] = useState<ConnectionTab>("clients");
  const [clientCount, setClientCount] = useState<number>(data.extension?.grants?.length ?? 0);

  useEffect(() => {
    const len = data.extension?.grants?.length;
    if (typeof len === "number") {
      setClientCount((prev) => (prev === 0 ? len : prev));
    }
  }, [data.extension?.grants]);

  const handleClientCountChange = useCallback((count: number) => {
    setClientCount(count);
  }, []);

  const grants = data.extension?.grants || [];
  const onlineCount = grants.filter((g) => g.online).length;
  const pendingCount = (data.extension?.pending_pairings || []).filter(
    (p) => p.status === "pending",
  ).length;
  const totalBadge = clientCount || grants.length;

  return (
    <section class="panel mg-section">
      <PageHeader
        title={t(locale, "navConnection")}
        meta={
          <>
            <StatusText
              state={onlineCount > 0 ? "active" : pendingCount > 0 ? "queued" : "off"}
              label={
                en
                  ? `${totalBadge} active, ${onlineCount} online`
                  : `${totalBadge} 个有效，${onlineCount} 个在线`
              }
              lang={uiLang}
            />
            <span class="ui-meta-sep" aria-hidden="true">·</span>
            <span class="ui-mono">{data.endpoint}</span>
          </>
        }
        description={
          en
            ? "Manage paired clients, approve requests, and access the local OpenAI-compatible API."
            : "管理已授权客户端、审批连接请求与查看本机 API。"
        }
      />

      <FeedbackBanner scope="connection" lang={uiLang} />

      <div class="conn-tabs">
        <div
          class="ds-segmented conn-tablist"
          role="tablist"
          aria-label={en ? "Clients and API sections" : "客户端与 API 分页"}
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") {
              return;
            }
            e.preventDefault();
            const next: ConnectionTab =
              e.key === "Home"
                ? "clients"
                : e.key === "End"
                  ? "api"
                  : tab === "clients"
                    ? "api"
                    : "clients";
            setTab(next);
            const targetId = next === "clients" ? "conn-tab-clients" : "conn-tab-api";
            document.getElementById(targetId)?.focus();
          }}
        >
          <Button
            id="conn-tab-clients"
            role="tab"
            aria-selected={tab === "clients" ? "true" : "false"}
            aria-controls="conn-panel-clients"
            tabIndex={tab === "clients" ? 0 : -1}
            onClick={() => setTab("clients")}
          >
            {en ? `Clients (${totalBadge})` : `客户端（${totalBadge}）`}
          </Button>
          <Button
            id="conn-tab-api"
            role="tab"
            aria-selected={tab === "api" ? "true" : "false"}
            aria-controls="conn-panel-api"
            tabIndex={tab === "api" ? 0 : -1}
            onClick={() => setTab("api")}
          >
            {en ? "Local API" : "本机 API"}
          </Button>
        </div>
      </div>

      <div
        id="conn-panel-clients"
        role="tabpanel"
        aria-labelledby="conn-tab-clients"
        hidden={tab !== "clients"}
        aria-hidden={tab !== "clients"}
      >
        <ClientsTab
          data={data}
          en={en}
          active={active && tab === "clients"}
          onRefresh={onRefresh}
          onClientCountChange={handleClientCountChange}
        />
      </div>

      <div
        id="conn-panel-api"
        role="tabpanel"
        aria-labelledby="conn-tab-api"
        hidden={tab !== "api"}
        aria-hidden={tab !== "api"}
      >
        <LocalApiTab data={data} en={en} onRefresh={onRefresh} />
      </div>
    </section>
  );
}
