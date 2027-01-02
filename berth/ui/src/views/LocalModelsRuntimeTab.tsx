import type { ReactNode } from "react";
import { ExtButton, ExtCallout, ExtInspectorSection, ExtKeyValueRow } from "@berth/ui-sdk";
import { formatBytes } from "../helpers";
import type { TranslateFn } from "../i18n";
import type { DeviceInfoResponse, RecommendationResponse } from "../types";

export interface LocalModelsRuntimeTabProps {
  readonly t: TranslateFn;
  readonly devices: DeviceInfoResponse | null;
  readonly recommend: RecommendationResponse | null;
  readonly busy: string | null;
  readonly onFetchRecommendation: () => void;
  readonly onRunRuntime: (action: "fallback-cpu" | "rollback") => void;
}

export function LocalModelsRuntimeTab({
  t,
  devices,
  recommend,
  busy,
  onFetchRecommendation,
  onRunRuntime,
}: LocalModelsRuntimeTabProps): ReactNode {
  return (
    <div className="ms-stack">
      <div className="ms-card">
        <ExtInspectorSection title={t("local.deviceSection")}>
          <ExtKeyValueRow
            label={t("local.deviceOs")}
            value={devices ? `${devices.os} / ${devices.arch}` : t("common.none")}
            mono
          />
          <ExtKeyValueRow
            label={t("local.deviceCpu")}
            value={devices ? `${devices.cpu_cores} cores · ${devices.memory}` : t("common.none")}
            mono
          />
          <ExtKeyValueRow
            label={t("local.deviceAccel")}
            value={
              devices
                ? `CUDA：${devices.cuda ? t("common.yes") : t("common.no")} · Metal：${devices.metal ? t("common.yes") : t("common.no")}`
                : t("common.none")
            }
          />
          <ExtKeyValueRow
            label={t("local.deviceGpus")}
            value={devices?.gpus?.length ? devices.gpus.join(", ") : t("common.none")}
          />
        </ExtInspectorSection>
        <div className="ms-row">
          <ExtButton variant="secondary" busy={busy === "recommend"} onClick={onFetchRecommendation}>
            {t("local.recommendBtn")}
          </ExtButton>
          <ExtButton variant="secondary" onClick={() => onRunRuntime("fallback-cpu")}>
            {t("local.fallbackCpu")}
          </ExtButton>
          <ExtButton variant="ghost" onClick={() => onRunRuntime("rollback")}>
            {t("local.runtimeRollback")}
          </ExtButton>
        </div>
        {recommend ? (
          <ExtCallout tone="info" icon="info">
            {t("local.recommendResult", {
              backend: recommend.backend,
              size: formatBytes(recommend.estimated_bytes),
            })}
          </ExtCallout>
        ) : null}
      </div>
    </div>
  );
}
