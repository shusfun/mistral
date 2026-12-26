import { useState } from "preact/hooks";
import { Button, IconPlus } from "@shared/design-system";
import { toUiLang, type ManagerLocale } from "../../i18n";
import type {
  CatalogAsset,
  DeploymentView,
  DeviceInfoResponse,
  RouteId,
  StatusResponse,
} from "../../types";
import { PageTabs, type PageTab } from "../../ui/page-tabs";
import { PageHeader } from "../../ui/primitives";
import { useLocalAssets } from "./assets-cache";
import type { DeviceDetectState } from "./device-view";
import { InstanceDrawer } from "./InstanceDrawer";
import { InstancesTab } from "./InstancesTab";
import { localModelsTabBadges } from "./instances-view";
import { ModelsTab } from "./ModelsTab";
import { RuntimeTab } from "./RuntimeTab";

export type { DeviceDetectState } from "./device-view";

type LocalModelsTabKey = "instances" | "models" | "runtime";

function normalizeTab(subPath: string): LocalModelsTabKey {
  const head = (subPath || "").split("/")[0].trim();
  if (head === "models" || head === "runtime") return head;
  return "instances";
}

export function LocalModelsPage(props: {
  data: StatusResponse;
  installedModels: CatalogAsset[];
  deviceInfo: DeviceInfoResponse | null;
  deviceDetectState: DeviceDetectState;
  subPath: string;
  locale: ManagerLocale;
  active: boolean;
  onRefresh: (trace?: string) => Promise<void>;
  onDetect: () => Promise<void>;
  onNavigate: (route: RouteId, subPath?: string) => void;
}) {
  const {
    data,
    installedModels,
    deviceInfo,
    deviceDetectState,
    subPath,
    locale,
    active,
    onRefresh,
    onDetect,
    onNavigate,
  } = props;

  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const tab = normalizeTab(subPath);
  const assets = useLocalAssets(data.settings.backend || "auto", uiLang);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerCreate, setDrawerCreate] = useState(false);
  const [editingDep, setEditingDep] = useState<DeploymentView | null>(null);

  const badges = localModelsTabBadges(data);

  const tabs: readonly PageTab<LocalModelsTabKey>[] = [
    {
      key: "instances",
      label: en ? "Instances" : "实例",
      count: badges.instances.count,
      tone: badges.instances.tone,
    },
    {
      key: "models",
      label: en ? "Model library" : "模型库",
      count: installedModels.length,
    },
    {
      key: "runtime",
      label: en ? "Runtime & hardware" : "运行时与硬件",
      count: badges.runtime?.count,
      tone: badges.runtime?.tone,
    },
  ];

  const openCreate = () => {
    setDrawerCreate(true);
    setEditingDep(null);
    setDrawerOpen(true);
  };

  const openEdit = (dep: DeploymentView) => {
    setDrawerCreate(false);
    setEditingDep(dep);
    setDrawerOpen(true);
  };

  return (
    <section class="panel mg-section lm-page">
      <PageHeader
        title={en ? "Local models" : "本地模型"}
        description={
          en
            ? "Run translation models locally as a backup or primary route to cloud channels."
            : "在本机运行翻译模型，作为云端渠道的备用或主力"
        }
        actions={
          tab === "instances" ? (
            <Button
              variant="primary"
              size="sm"
              icon={<IconPlus size={14} />}
              onClick={openCreate}
            >
              {en ? "New instance" : "新建实例"}
            </Button>
          ) : undefined
        }
      />

      <PageTabs
        tabs={tabs}
        value={tab}
        onSelect={(key) => onNavigate("local-models", key)}
        label={en ? "Local models sections" : "本地模型分区"}
      />

      <div hidden={tab !== "instances"}>
        <InstancesTab
          data={data}
          installedModels={installedModels}
          deviceInfo={deviceInfo}
          locale={locale}
          onRefresh={onRefresh}
          onNavigate={onNavigate}
          onOpenCreate={openCreate}
          onOpenEdit={openEdit}
        />
      </div>

      <div hidden={tab !== "models"}>
        <ModelsTab
          data={data}
          installedModels={installedModels}
          deviceInfo={deviceInfo}
          assets={assets}
          locale={locale}
          hidden={!active || tab !== "models"}
          onRefresh={onRefresh}
        />
      </div>

      <div hidden={tab !== "runtime"}>
        <RuntimeTab
          data={data}
          deviceInfo={deviceInfo}
          deviceDetectState={deviceDetectState}
          assets={assets}
          locale={locale}
          onRefresh={onRefresh}
          onDetect={onDetect}
          onNavigate={onNavigate}
        />
      </div>

      <InstanceDrawer
        open={drawerOpen}
        hidden={!active || tab !== "instances"}
        isCreateMode={drawerCreate}
        editingDep={editingDep}
        data={data}
        installedModels={installedModels}
        locale={locale}
        onClose={() => setDrawerOpen(false)}
        onRefresh={onRefresh}
        onNavigate={onNavigate}
      />
    </section>
  );
}
