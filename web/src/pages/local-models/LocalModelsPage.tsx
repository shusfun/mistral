import { Button, IconTerminal } from "@shared/design-system";
import { formatRuntimeState, toUiLang, type ManagerLocale } from "../../i18n";
import type { DeploymentView, StatusResponse } from "../../types";
import { DataTable, type Column } from "../../ui/data-table";
import { EmptyState, PageHeader, Section } from "../../ui/primitives";
import { StatusText, type StatusState } from "../../ui/status-text";

function deploymentStatusState(state?: string): StatusState {
  switch (state) {
    case "running":
      return "ok";
    case "starting":
    case "loading":
    case "stopping":
      return "active";
    case "failed":
    case "cooldown":
      return "fault";
    default:
      return "off";
  }
}

/**
 * 二阶段暂留回退页：仅提供运行中本地推理实例的原始引擎 `/ui` 打开入口。
 * 实例增删改启停、模型下载与运行时管理均由 Berth 原生页托管。
 */
export function LocalModelsPage({
  data,
  locale,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const openWebUI = (d: DeploymentView) => {
    const target = d.default ? "" : d.id;
    window.open(
      target ? `/ui?instance=${encodeURIComponent(target)}` : "/ui",
      "_blank",
      "noopener,noreferrer",
    );
  };

  const columns: Column<DeploymentView>[] = [
    {
      key: "instance",
      header: en ? "Instance" : "实例",
      priority: "primary",
      render: (d) => (
        <div class="lm-cell-stack">
          <strong class="lm-cell-title">
            {d.default ? (en ? "Default instance" : "默认实例") : d.id}
          </strong>
          <span class="lm-cell-sub">{d.model || "—"}</span>
        </div>
      ),
    },
    {
      key: "status",
      header: en ? "Status" : "状态",
      priority: "primary",
      render: (d) => (
        <StatusText
          state={deploymentStatusState(d.status?.state)}
          label={formatRuntimeState(locale, d.status?.state)}
        />
      ),
    },
    {
      key: "action",
      header: en ? "Engine UI" : "原始引擎页",
      align: "end",
      width: "160px",
      render: (d) => (
        <Button
          size="sm"
          variant="secondary"
          icon={<IconTerminal size={14} />}
          disabled={d.status?.state !== "running"}
          onClick={() => openWebUI(d)}
        >
          {en ? "Open /ui" : "打开 /ui"}
        </Button>
      ),
    },
  ];

  return (
    <section class="panel mg-section lm-page">
      <PageHeader
        title={en ? "Raw Engine /ui" : "原始引擎 /ui"}
        description={
          en
            ? "Open the upstream mistral.rs /ui page for running local deployments. Manage models, runtimes, and instances in the Berth native page."
            : "打开运行中本地推理实例的原始 mistral.rs /ui 页面。模型下载、实例启停与运行时管理请在 Berth 原生页操作。"
        }
      />

      <Section title={en ? "Local instances" : "本地推理实例"} flush>
        <DataTable
          label={en ? "Local instances" : "本地推理实例"}
          rows={data.deployments || []}
          rowKey={(d) => d.id}
          columns={columns}
          fixedLayout
          empty={
            <EmptyState
              compact
              title={en ? "No local deployments configured" : "尚未配置本地推理实例"}
            >
              {en
                ? "Configure and start local deployments in the Berth native page first."
                : "请先在 Berth 原生页配置并启动本地推理实例。"}
            </EmptyState>
          }
        />
      </Section>
    </section>
  );
}
