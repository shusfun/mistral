import { IconExternalLink, IconRefresh, IconTrash } from "@shared/design-system";
import type { DeploymentView } from "../../types";
import type { MenuItem } from "../../ui/overlays";
import { IconFileText, IconFlask, IconRotateLeft } from "./local-icons";
import { isInstanceBusyState } from "./instances-view";

export interface BuildInstanceRowMenuOptions {
  dep: DeploymentView;
  en: boolean;
  runtimeReady: boolean;
  isRestartBusy: boolean;
  isRollbackBusy: boolean;
  isDeleteBusy: boolean;
  onTest: (dep: DeploymentView) => void;
  onOpenWebUI: (dep: DeploymentView) => void;
  onRestart: (dep: DeploymentView) => void;
  onLoadLogs: (dep: DeploymentView) => void;
  onRollback: (dep: DeploymentView) => void;
  onDelete: (dep: DeploymentView) => void;
}

export function buildInstanceRowMenu(opts: BuildInstanceRowMenuOptions): MenuItem[] {
  const {
    dep: d,
    en,
    runtimeReady,
    isRestartBusy,
    isRollbackBusy,
    isDeleteBusy,
    onTest,
    onOpenWebUI,
    onRestart,
    onLoadLogs,
    onRollback,
    onDelete,
  } = opts;
  const isRunning = d.status.state === "running";
  const busyNow = isInstanceBusyState(d);
  const items: MenuItem[] = [
    {
      key: "test",
      label: en ? "Test" : "测试",
      icon: <IconFlask size={14} />,
      disabled: !runtimeReady || d.status.state === "starting" || d.status.state === "loading",
      onSelect: () => onTest(d),
    },
  ];
  if (isRunning) {
    items.push(
      {
        key: "webui",
        label: en ? "Open WebUI" : "打开 WebUI",
        icon: <IconExternalLink size={14} />,
        onSelect: () => onOpenWebUI(d),
      },
      {
        key: "restart",
        label: en ? "Restart" : "重启",
        icon: <IconRefresh size={14} />,
        disabled: isRestartBusy,
        onSelect: () => onRestart(d),
      },
    );
  }
  items.push({
    key: "logs",
    label: en ? "View logs" : "查看日志",
    icon: <IconFileText size={14} />,
    onSelect: () => onLoadLogs(d),
  });
  if (d.previous_model) {
    items.push({
      key: "rollback",
      label: en ? "Roll back to previous model" : "回滚到上一版模型",
      icon: <IconRotateLeft size={14} />,
      disabled: busyNow || isRollbackBusy,
      onSelect: () => onRollback(d),
    });
  }
  if (!d.default) {
    items.push({
      key: "delete",
      label: busyNow
        ? en
          ? "Delete (stop first)"
          : "删除（请先停止）"
        : en
          ? "Delete"
          : "删除",
      icon: <IconTrash size={14} />,
      danger: true,
      disabled: busyNow || isDeleteBusy,
      onSelect: () => onDelete(d),
    });
  }
  return items;
}
