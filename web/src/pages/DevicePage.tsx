import {
  Badge,
  Button,
  DataList,
  FeedbackBanner,
  IconRefresh,
  MetricGrid,
  SettingGroup,
  SettingRow,
  formatBytes,
  resolveError,
  runTracked,
  useFeedbackStore,
} from "@shared/design-system";
import { formatBackend, t, toUiLang, type ManagerLocale } from "../i18n";
import type { DeviceInfoResponse, StatusResponse } from "../types";
import { PageHeader } from "../ui/primitives";

// M-34: All device fields & memory units localized cleanly without mixed raw English ("unknown" -> "未知")
export function DevicePage({
  deviceInfo,
  data,
  locale,
  active = true,
  onDetect,
}: {
  deviceInfo: DeviceInfoResponse | null;
  data?: StatusResponse;
  locale: ManagerLocale;
  active?: boolean;
  onDetect: () => Promise<void>;
}) {
  void active;
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const formatOsArch = (osName?: string, arch?: string) => {
    if (!osName) return t(locale, "unknown");
    const osLabel =
      osName === "windows"
        ? "Windows"
        : osName === "darwin"
          ? "macOS"
          : osName === "linux"
            ? "Linux"
            : osName;
    const archLabel =
      arch === "amd64"
        ? "x86_64"
        : arch === "arm64"
          ? "ARM64"
          : arch || "";
    return `${osLabel} · ${archLabel}`;
  };

  const gpuItems = deviceInfo?.gpu_details?.length
    ? deviceInfo.gpu_details.map((g, idx) => ({
        key: `${g.name}-${idx}`,
        title: g.name,
        subtitle: [
          g.driver ? `${en ? "Driver" : "驱动"}: ${g.driver}` : "",
          `${en ? "VRAM" : "显存"}: ${g.total_bytes > 0 ? formatBytes(g.total_bytes, uiLang) : t(locale, "unknown")}${g.available_bytes > 0 ? ` (${en ? "Free" : "可用"} ${formatBytes(g.available_bytes, uiLang)})` : ""}`,
        ]
          .filter(Boolean)
          .join(" · "),
      }))
    : (deviceInfo?.gpus || [])
        .filter((line) => line && line.trim())
        .map((line, idx) => ({
          key: `raw-${idx}`,
          title: line,
          subtitle: "",
        }));

  return (
    <section class="panel mg-section">
      <PageHeader
        title={t(locale, "navDevice")}
        meta={<><Badge
            tone={
              deviceInfo?.cuda || deviceInfo?.metal ? "success" : "neutral"
            }
          >
            {deviceInfo?.cuda
              ? "CUDA"
              : deviceInfo?.metal
                ? "Metal"
                : "CPU"}
          </Badge></>}
        actions={<><Button
          size="sm"
          icon={<IconRefresh size={13} />}
          busy={store.isBusy("device:detect")}
          onClick={() =>
            void runTracked(
              { key: "device:detect", scope: "device", lang: uiLang },
              onDetect,
            )
          }
        >
          {en ? "Re-detect" : "重新检测"}
        </Button></>}
      />

      <FeedbackBanner scope="device" lang={uiLang} />

      <MetricGrid
        items={[
          {
            label: en ? "Platform" : "系统与架构",
            value: formatOsArch(deviceInfo?.os, deviceInfo?.arch),
          },
          {
            label: en ? "Logical CPU" : "逻辑核心数",
            value: deviceInfo?.cpu_cores
              ? en
                ? `${deviceInfo.cpu_cores} cores`
                : `${deviceInfo.cpu_cores} 核`
              : t(locale, "unknown"),
          },
          {
            label: en ? "Total RAM" : "系统总内存",
            value:
              deviceInfo?.memory_bytes && deviceInfo.memory_bytes > 0
                ? formatBytes(deviceInfo.memory_bytes, uiLang)
                : t(locale, "unknown"),
          },
          {
            label: en ? "Available RAM" : "当前可用内存",
            value:
              deviceInfo?.available_bytes && deviceInfo.available_bytes > 0
                ? formatBytes(deviceInfo.available_bytes, uiLang)
                : t(locale, "unknown"),
          },
        ]}
      />

      <SettingGroup title={en ? "Backend Status" : "后端状态区分"}>
        <SettingRow
          title={en ? "Detected hardware" : "已检测到"}
          description={
            en
              ? "Best acceleration backend detected on this machine"
              : "本机硬件检测到的最高可用加速后端"
          }
        >
          <Badge tone={deviceInfo?.cuda || deviceInfo?.metal ? "success" : "neutral"}>
            {deviceInfo
              ? deviceInfo.cuda
                ? "CUDA"
                : deviceInfo.metal
                  ? "Metal"
                  : "CPU"
              : t(locale, "unknown")}
          </Badge>
        </SettingRow>
        <SettingRow
          title={en ? "Configured backend" : "当前设置"}
          description={
            en
              ? "Default backend preference saved in settings"
              : "设置里保存的默认推理后端偏好"
          }
        >
          <Badge tone="neutral">
            {data?.settings.backend
              ? formatBackend(locale, data.settings.backend)
              : t(locale, "unknown")}
          </Badge>
        </SettingRow>
        <SettingRow
          title={en ? "Active runtime" : "实际运行"}
          description={
            en
              ? "Backend currently used by the default local model"
              : "默认本地模型当前实际使用的后端"
          }
        >
          <Badge
            tone={
              data?.status.state === "running"
                ? data.status.degraded_cpu
                  ? "warning"
                  : "success"
                : "neutral"
            }
          >
            {!data
              ? t(locale, "unknown")
              : data.status.state === "running"
                ? formatBackend(locale, data.status.backend || data.selected_backend)
                : en
                  ? "Not running"
                  : "未运行"}
          </Badge>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={en ? "Backend Compatibility" : "加速后端可用性（已检测到）"}>
        <SettingRow
          title="CPU"
          description={
            en
              ? "Universal x86_64 and ARM64 execution"
              : "通用处理器执行，无需额外显卡驱动"
          }
        >
          <Badge tone="success">{t(locale, "available")}</Badge>
        </SettingRow>

        <SettingRow
          title="NVIDIA CUDA"
          description={
            deviceInfo?.cuda
              ? en
                ? "NVIDIA driver detected"
                : "已检测到可用 NVIDIA 显卡驱动"
              : deviceInfo?.cuda_reason
                ? resolveError(deviceInfo.cuda_reason, uiLang).message
                : t(locale, "unavailable")
          }
        >
          <Badge tone={deviceInfo?.cuda ? "success" : "neutral"}>
            {deviceInfo?.cuda
              ? t(locale, "available")
              : t(locale, "unavailable")}
          </Badge>
        </SettingRow>

        {deviceInfo?.os === "darwin" ? (
          <SettingRow
            title="Apple Metal"
            description={
              en
                ? "Apple Silicon unified memory GPU acceleration"
                : "Apple Silicon 统一内存 GPU 加速"
            }
          >
            <Badge tone={deviceInfo.metal ? "success" : "neutral"}>
              {deviceInfo.metal
                ? t(locale, "available")
                : t(locale, "unavailable")}
            </Badge>
          </SettingRow>
        ) : null}
      </SettingGroup>

      {deviceInfo?.os === "windows" ? (
        <SettingGroup title={en ? "System Dependencies" : "系统依赖"}>
          <SettingRow
            title={
              en
                ? "Microsoft VC++ Redistributable (x64)"
                : "Microsoft VC++ 运行库（vcruntime140）"
            }
            description={
              deviceInfo.vc_runtime
                ? en
                  ? "Verified in System32"
                  : "系统已安装所需运行库"
                : en
                  ? "Missing vcruntime140.dll — install Microsoft VC++ x64 Redistributable if startup fails"
                  : "未检测到 vcruntime140.dll，若引擎无法启动请安装微软 VC++ x64 运行库"
            }
          >
            <Badge tone={deviceInfo.vc_runtime ? "success" : "warning"}>
              {deviceInfo.vc_runtime
                ? t(locale, "available")
                : t(locale, "unavailable")}
            </Badge>
          </SettingRow>
        </SettingGroup>
      ) : null}

      <SettingGroup
        title={en ? "Graphics Adapters" : "图形显卡适配器（DXGI / 驱动）"}
        padded
      >
        <DataList
          items={gpuItems}
          getKey={(g) => g.key}
          emptyMessage={
            en
              ? "No dedicated graphics adapters reported."
              : "未枚举到独立或硬件加速显卡适配器。"
          }
          lang={uiLang}
          renderItem={(g) => (
            <div class="list-row-main">
              <strong>{g.title}</strong>
              {g.subtitle ? <p class="hint">{g.subtitle}</p> : null}
            </div>
          )}
        />
      </SettingGroup>
    </section>
  );
}
