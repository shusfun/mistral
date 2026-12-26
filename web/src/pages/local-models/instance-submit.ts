import {
  confirmAction,
  feedbackStore,
  toast,
  type UiLang,
} from "@shared/design-system";
import { api, traceUiSave } from "../../api";
import { resolveTaskTriggerError } from "../../long-task";
import type { CatalogAsset, DeploymentView } from "../../types";
import type { InstanceFormValues } from "./instances-view";

export async function submitInstanceForm(opts: {
  form: InstanceFormValues;
  isDefault: boolean;
  editingDep: DeploymentView | null;
  installedModels: readonly CatalogAsset[];
  deployAndStart: boolean;
  uiLang: UiLang;
  onRefresh: (trace?: string) => Promise<void>;
  onClose: () => void;
}): Promise<void> {
  const {
    form,
    isDefault,
    editingDep,
    installedModels,
    deployAndStart,
    uiLang,
    onRefresh,
    onClose,
  } = opts;
  const en = uiLang === "en";

  await traceUiSave(async (trace) => {
    const cleanId = isDefault ? "default" : form.id.trim();
    const [model, model_version] = form.modelKey.split("@");
    const existingRunning =
      editingDep &&
      (editingDep.status.state === "running" ||
        editingDep.status.state === "loading");
    if (existingRunning && deployAndStart) {
      const ok = await confirmAction({
        message: en
          ? `Instance "${cleanId}" is currently running. Restart it with the new configuration?`
          : `实例「${cleanId}」正在运行，是否重启并应用新配置？`,
        lang: uiLang,
      });
      if (!ok) return;
    }

    const tuning = {
      context: Number(form.context) || 0,
      sequences: Number(form.sequences) || 0,
      gpu_layers: Number(form.gpuLayers) || 0,
      gpu_memory_utilization: form.gpuUtil,
      kv_cache: form.kvCache.trim(),
      isq: form.isq,
      batch_tokens: Number(form.batchTokens) || 0,
    };
    const matchedAsset = installedModels.find(
      (m) => m.id === model && (!model_version || m.version === model_version),
    );

    if (deployAndStart) {
      try {
        await api(
          "/api/v1/deployments/prepare",
          {
            id: isDefault ? "" : cleanId,
            model,
            model_version: model_version || "",
            repository: matchedAsset?.repository || "",
            backend: form.backend,
            recommend: form.recommend,
            start: true,
            restart: Boolean(existingRunning),
            auto_start: form.autoStart,
            idle_minutes: Number(form.idleMinutes) || 0,
            tuning,
          },
          { trace },
        );
      } catch (err) {
        const resolved = resolveTaskTriggerError(err, uiLang);
        if (!resolved.cancelled) {
          feedbackStore.setBanner("dep-editor", {
            tone: "error",
            message: resolved.message,
            detail: resolved.detail,
          });
        }
        return;
      }
      await onRefresh(trace);
      onClose();
      return;
    }

    if (isDefault && editingDep) {
      await api(
        "/api/v1/settings",
        {
          ...(model !== editingDep.model ||
          (model_version || "") !== (editingDep.model_version || "")
            ? { model, model_version: model_version || "" }
            : {}),
          backend: form.backend,
          auto_start: form.autoStart,
          idle_minutes: Number(form.idleMinutes) || 0,
        },
        { trace },
      );
      toast(en ? "Saved default instance." : "已保存默认实例配置。", "success");
    } else {
      await api(
        "/api/v1/deployments",
        {
          id: cleanId,
          model,
          model_version: model_version || "",
          backend: form.backend,
          auto_start: form.autoStart,
          idle_minutes: Number(form.idleMinutes) || 0,
          tuning,
        },
        { trace },
      );
      toast(
        en ? `Saved instance ${cleanId}.` : `已保存实例 ${cleanId}。`,
        "success",
      );
    }
    await onRefresh(trace);
    onClose();
  });
}
