import type { JSX } from "preact";
import { useState } from "preact/hooks";
import { Button, FeedbackBanner, IconDownload } from "@shared/design-system";
import { t, toUiLang, type ManagerLocale } from "../../i18n";
import type { RouteId, StatusResponse } from "../../types";
import { PageTabs, type PageTab } from "../../ui/page-tabs";
import { PageHeader } from "../../ui/primitives";
import { DiagnosticsDialog } from "./DiagnosticsDialog";
import { parseTasksSubPath } from "./log-lines";
import { LogsTab } from "./LogsTab";
import { TasksTab } from "./TasksTab";
import {
  resolveTasksTabBadge,
  type TasksTabKey,
} from "./tasks-view";

export function TasksPage({
  data,
  subPath,
  locale,
  active,
  onRefresh,
  onNavigate,
}: {
  data: StatusResponse;
  subPath: string;
  locale: ManagerLocale;
  active: boolean;
  onRefresh: () => Promise<void>;
  onNavigate: (route: RouteId, subPath?: string) => void;
}): JSX.Element {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const { tab, filter } = parseTasksSubPath(subPath);
  const [diagOpen, setDiagOpen] = useState(false);
  const [logsMounted, setLogsMounted] = useState(tab === "logs");

  if (tab === "logs" && !logsMounted) {
    setLogsMounted(true);
  }

  const badge = resolveTasksTabBadge(data.operations || []);
  const tabs: PageTab<TasksTabKey>[] = [
    {
      key: "tasks",
      label: en ? "Tasks" : "任务",
      count: badge.count,
      tone: badge.tone,
    },
    {
      key: "logs",
      label: en ? "Logs" : "运行日志",
    },
  ];

  return (
    <section class="panel mg-section tl-page">
      <PageHeader
        title={t(locale, "navTasks")}
        actions={
          <Button
            size="sm"
            variant="secondary"
            icon={<IconDownload size={14} />}
            onClick={() => setDiagOpen(true)}
          >
            {en ? "Export diagnostics" : "导出诊断包"}
          </Button>
        }
      />

      <PageTabs<TasksTabKey>
        tabs={tabs}
        value={tab}
        label={en ? "Tasks and logs" : "任务与日志"}
        onSelect={(key) => onNavigate("tasks", key)}
      />

      <FeedbackBanner scope="tasks" lang={uiLang} />

      <div hidden={tab !== "tasks"}>
        <TasksTab
          operations={data.operations || []}
          defaultModel={
            data.settings?.model ||
            data.deployments?.find((d) => d.default)?.model ||
            data.deployments?.find((d) => d.default)?.id
          }
          locale={locale}
          onRefresh={onRefresh}
          onNavigate={onNavigate}
        />
      </div>

      {logsMounted ? (
        <div hidden={tab !== "logs"}>
          <LogsTab
            locale={locale}
            active={active && tab === "logs"}
            presetFilter={filter}
          />
        </div>
      ) : null}

      <DiagnosticsDialog
        open={diagOpen && active}
        locale={locale}
        onClose={() => setDiagOpen(false)}
      />
    </section>
  );
}
