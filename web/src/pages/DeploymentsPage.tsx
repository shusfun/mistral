import { useEffect, useRef, useState } from "preact/hooks";
import {
  Badge,
  Button,
  CopyField,
  DataList,
  Disclosure,
  FeedbackBanner,
  IconArrowLeft,
  IconBox,
  IconChevronRight,
  IconExternalLink,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSquare,
  IconTrash,
  Select,
  SettingGroup,
  SettingRow,
  Switch,
  NumberStepper,
  Slider,
  SearchInput,
  TextInput,
  confirmAction,
  createRequestGate,
  feedbackStore,
  formatBytes,
  resolveError,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand, traceUiSave } from "../api";
import { OperationProgress } from "../components/OperationProgress";
import {
  formatBackend,
  formatRuntimeState,
  formatStage,
  t,
  toUiLang,
  type ManagerLocale,
} from "../i18n";
import {
  getDeploymentDisplayName,
  pickDeploymentFallbackOp,
  pickDeploymentPrepareOp,
} from "../deployment-ops";
import { resolveTaskTriggerError } from "../long-task";
import {
  formatOperationKind,
  formatOperationStep,
} from "../operation-labels";
import type {
  CapabilitiesResponse,
  CatalogAsset,
  DeploymentView,
  OperationItem,
  RecommendationResponse,
  StatusResponse,
} from "../types";
import { PageHeader } from "../ui/primitives";
import { getBackendOptions } from "./ModelsPage";

export function DeploymentsPage({
  data,
  subPath,
  installedModels,
  locale,
  active = true,
  onRefresh,
  onNavigateHash,
}: {
  data: StatusResponse;
  subPath: string; // "" | "new" | "<deploymentId>"
  installedModels: CatalogAsset[];
  locale: ManagerLocale;
  active?: boolean;
  onRefresh: (trace?: string) => Promise<void>;
  onNavigateHash: (hash: string) => void;
}) {
  void active;
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const hasEngine = Boolean(data.settings.engine);
  const hasModels = installedModels.length > 0;
  const runtimeReady = Boolean(data.settings.engine && data.model_revision);
  const defaultIdleMinutes = data.settings.idle_minutes ?? 30;

  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");

  const [testResults, setTestResults] = useState<
    Record<string, { latencyMs: number; sample: string }>
  >({});
  const [engineLogs, setEngineLogs] = useState<Record<string, string>>({});

  const isCreateMode = subPath === "new";
  const editingDep =
    !isCreateMode && subPath
      ? data.deployments.find((d) => d.id === subPath) || null
      : null;

  const [formId, setFormId] = useState("");
  const [formModelKey, setFormModelKey] = useState("");
  const [formBackend, setFormBackend] = useState("auto");
  const [formAutoStart, setFormAutoStart] = useState(true);
  const [formIdleMinutes, setFormIdleMinutes] = useState(defaultIdleMinutes);
  const [formRecommend, setFormRecommend] = useState(false);
  const [formContext, setFormContext] = useState(4096);
  const [formSequences, setFormSequences] = useState(1);
  const [formGpuLayers, setFormGpuLayers] = useState(0);
  const [formGpuUtil, setFormGpuUtil] = useState(0);
  const [formKvCache, setFormKvCache] = useState("");
  const [formIsq, setFormIsq] = useState("");
  const [formBatchTokens, setFormBatchTokens] = useState(0);
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(
    null,
  );
  const [recommendation, setRecommendation] =
    useState<RecommendationResponse | null>(null);

  const capGateRef = useRef(createRequestGate());
  const recGateRef = useRef(createRequestGate());

  const loadCapabilities = async (backend: string, options?: { silent?: boolean }) => {
    const ticket = capGateRef.current.next();
    try {
      const res = await api<CapabilitiesResponse>(
        `/api/v1/capabilities?backend=${encodeURIComponent(backend)}`,
        undefined,
        { signal: ticket.signal, silent: options?.silent },
      );
      if (ticket.isCurrent()) {
        setCapabilities(res);
      }
    } catch {
      // ignore aborted or transient capability check
    }
  };

  useEffect(() => {
    if (!isCreateMode && !editingDep) return;
    if (isCreateMode) {
      const firstModel = installedModels[0];
      setFormId("");
      setFormModelKey(
        firstModel ? `${firstModel.id}@${firstModel.version}` : "",
      );
      setFormBackend(data.settings.backend || "auto");
      setFormAutoStart(true);
      setFormIdleMinutes(defaultIdleMinutes);
      setFormRecommend(false);
      setFormContext(4096);
      setFormSequences(1);
      setFormGpuLayers(0);
      setFormGpuUtil(0);
      setFormKvCache("");
      setFormIsq("");
      setFormBatchTokens(0);
      setRecommendation(null);
      void loadCapabilities(data.settings.backend || "auto", { silent: true });
      return;
    }
    if (editingDep) {
      setFormId(editingDep.id);
      const matchedInstalled =
        installedModels.find(
          (m) =>
            m.id === editingDep.model &&
            (!editingDep.model_version ||
              m.version === editingDep.model_version),
        ) || null;
      setFormModelKey(
        matchedInstalled
          ? `${matchedInstalled.id}@${matchedInstalled.version}`
          : editingDep.model
            ? editingDep.model_version
              ? `${editingDep.model}@${editingDep.model_version}`
              : editingDep.model
            : "",
      );
      setFormBackend(editingDep.backend || "auto");
      setFormAutoStart(editingDep.auto_start);
      setFormIdleMinutes(editingDep.idle_minutes ?? defaultIdleMinutes);
      setFormRecommend(false);
      setFormContext(editingDep.tuning?.context || 0);
      setFormSequences(editingDep.tuning?.sequences || 0);
      setFormGpuLayers(editingDep.tuning?.gpu_layers || 0);
      setFormGpuUtil(editingDep.tuning?.gpu_memory_utilization || 0);
      setFormKvCache(editingDep.tuning?.kv_cache || "");
      setFormIsq(editingDep.tuning?.isq || "");
      setFormBatchTokens(editingDep.tuning?.batch_tokens || 0);
      setRecommendation(null);
      void loadCapabilities(editingDep.backend || "auto", { silent: true });
    }
  }, [subPath, editingDep?.id, installedModels.length]);

  const effectiveStatusBadge = (d: DeploymentView) => {
    const activeOp = pickDeploymentPrepareOp(data.operations, d);
    const isPrepRunning = activeOp?.state === "running";
    const fallbackOp = pickDeploymentFallbackOp(data.operations, d);
    const isFallbackRunning = fallbackOp?.state === "running";
    const st = d.status.state;
    if (st === "running") {
      return {
        tone: "success" as const,
        text: formatRuntimeState(locale, "running"),
      };
    }
    if (st === "starting" || st === "loading") {
      return {
        tone: "info" as const,
        text:
          formatStage(locale, d.status.stage) || formatRuntimeState(locale, st),
      };
    }
    if (isPrepRunning && activeOp) {
      return {
        tone: "info" as const,
        text:
          formatOperationStep(activeOp.step, uiLang) ||
          formatRuntimeState(locale, "loading"),
      };
    }
    if (isFallbackRunning) {
      return {
        tone: "info" as const,
        text: formatOperationKind("fallback_cpu", uiLang),
      };
    }
    if (st === "failed" || st === "cooldown") {
      return { tone: "error" as const, text: formatRuntimeState(locale, st) };
    }
    if (st === "stopping") {
      return { tone: "warning" as const, text: formatRuntimeState(locale, st) };
    }
    return {
      tone: "neutral" as const,
      text: formatRuntimeState(locale, st || "stopped"),
    };
  };

  const handleCancelOp = (op: OperationItem, scope = "deployments") =>
    runTracked({ key: `op:cancel:${op.id}`, scope, lang: uiLang }, async () => {
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefresh();
    });

  const handleRetryPrepare = (op: OperationItem, scope = "deployments") =>
    runTracked({ key: `op:retry:${op.id}`, scope, lang: uiLang }, async () => {
      if (!op.prepare) return;
      try {
        feedbackStore.clearBanner(scope);
        await api("/api/v1/deployments/prepare", op.prepare);
        await onRefresh();
      } catch (err) {
        const resolved = resolveTaskTriggerError(err, uiLang);
        if (!resolved.cancelled) {
          feedbackStore.setBanner(scope, {
            tone: "error",
            message: resolved.message,
            detail: resolved.detail,
          });
        }
      }
    });

  const handleDeploymentRuntime = (
    d: DeploymentView,
    action: "start" | "stop" | "restart" | "fallback-cpu",
  ) =>
    runTracked(
      { key: `dep:${d.id}:${action}`, scope: "deployments", lang: uiLang },
      async () => {
        try {
          feedbackStore.clearBanner("deployments");
          if (action === "fallback-cpu") {
            await api("/api/v1/runtime/fallback-cpu", {
              id: d.default ? "" : d.id,
            });
          } else {
            const q = d.default ? "" : `?model=${encodeURIComponent(d.id)}`;
            await api(`/api/v1/runtime/${action}${q}`, {});
          }
          if (action === "start" || action === "restart") {
            setTestResults((prev) => {
              const copy = { ...prev };
              delete copy[d.id];
              return copy;
            });
          }
          await onRefresh();
        } catch (err) {
          const resolved = resolveTaskTriggerError(err, uiLang);
          if (!resolved.cancelled) {
            feedbackStore.setBanner("deployments", {
              tone: "error",
              message: resolved.message,
              detail: resolved.detail,
            });
          }
        }
      },
    );

  const handleTestDeployment = (d: DeploymentView) =>
    runTracked(
      { key: `dep:${d.id}:test`, scope: "deployments", lang: uiLang },
      async () => {
        const started = performance.now();
        const res = await api<{ segments: { translation?: string }[] }>(
          "/api/v1/translate",
          {
            text: "Fast local translation.",
            routing: "local-only",
            model: d.default ? "" : d.id,
            target_lang: "zh-CN",
          },
        );
        const latencyMs = Math.round(performance.now() - started);
        const sample = res.segments?.[0]?.translation || "OK";
        setTestResults((prev) => ({
          ...prev,
          [d.id]: { latencyMs, sample },
        }));
        toast(
          en
            ? `${d.id} responded in ${latencyMs} ms: ${sample}`
            : `实例 ${d.id} 推理通过（${latencyMs} ms）：${sample}`,
          "success",
        );
        await onRefresh();
      },
    );

  const handleDeleteDeployment = async (d: DeploymentView) => {
    if (d.default) return;
    if (
      d.status.state === "running" ||
      d.status.state === "starting" ||
      d.status.state === "loading"
    ) {
      feedbackStore.reportError(
        "deployments",
        new Error("stop_before_switch"),
        uiLang,
      );
      return;
    }
    const ok = await confirmAction({
      title: en ? "Delete Deployment Configuration" : "删除部署实例配置",
      message: en
        ? `Remove deployment "${d.id}"? Downloaded model weights (${d.model}) and runtime binaries will NOT be deleted.`
        : `确定移除部署实例「${d.id}」吗？仅删除该部署配置，已下载的模型权重（${d.model}）与运行时文件均会完整保留。`,
      danger: true,
      lang: uiLang,
    });
    if (!ok) return;

    await runTracked(
      { key: `dep:${d.id}:delete`, scope: "deployments", lang: uiLang },
      async () => {
        await api("/api/v1/deployments/delete", { id: d.id });
        await onRefresh();
        if (subPath === d.id) {
          onNavigateHash("#instances");
        }
        toast(
          en ? `Removed deployment ${d.id}.` : `已移除部署配置 ${d.id}。`,
          "success",
        );
      },
    );
  };

  const handleRollbackDeployment = async (d: DeploymentView) => {
    if (!d.previous_model) return;
    const ok = await confirmAction({
      message: en
        ? `Roll deployment "${d.id}" back to model "${d.previous_model}"?`
        : `确定将实例「${d.id}」切回上一模型「${d.previous_model}」吗？`,
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked(
      { key: `dep:${d.id}:rollback`, scope: "deployments", lang: uiLang },
      async () => {
        if (d.default) {
          await api("/api/v1/models/rollback", {});
        } else {
          await api("/api/v1/deployments/rollback", { id: d.id });
        }
        await onRefresh();
        toast(
          en ? "Rolled back to previous model." : "已切回上一模型配置。",
          "success",
        );
      },
    );
  };

  const handleLoadEngineLogs = (d: DeploymentView) =>
    runTracked(
      { key: `dep:${d.id}:logs`, scope: "deployments", lang: uiLang },
      async () => {
        const q = d.default ? "" : `?id=${encodeURIComponent(d.id)}`;
        const res = await api<{ logs: string }>(`/api/v1/deployments/logs${q}`);
        setEngineLogs((prev) => ({
          ...prev,
          [d.id]:
            res.logs || (en ? "(No engine output yet)" : "（暂无引擎运行输出）"),
        }));
      },
    );

  const handleRecommend = () =>
    runTracked(
      { key: "dep-form:recommend", scope: "dep-editor", lang: uiLang },
      async () => {
        const [mId, mVer] = formModelKey.split("@");
        if (!mId) throw new Error("chooseModel");
        const ticket = recGateRef.current.next();
        const rec = await api<RecommendationResponse>(
          `/api/v1/recommend?model=${encodeURIComponent(mId)}&version=${encodeURIComponent(mVer || "")}`,
          undefined,
          { signal: ticket.signal },
        );
        if (!ticket.isCurrent()) return;
        setRecommendation(rec);
        setFormBackend(rec.backend);
        await loadCapabilities(rec.backend);
        if (rec.tuning.context) setFormContext(rec.tuning.context);
        if (rec.tuning.sequences) setFormSequences(rec.tuning.sequences);
        if (rec.tuning.isq !== undefined) setFormIsq(rec.tuning.isq);
        toast(
          en
            ? `Applied recommended ${rec.backend.toUpperCase()} configuration.`
            : `已填入针对本机硬件推荐的 ${rec.backend.toUpperCase()} 参数。`,
          "success",
        );
      },
    );

  const handleSaveDeployment = (deployAndStart: boolean) =>
    runTracked(
      {
        key: deployAndStart ? "dep-form:prepare" : "dep-form:save",
        scope: "dep-editor",
        lang: uiLang,
      },
      () => traceUiSave(async trace => {
        const isDefault = editingDep?.default === true;
        const cleanId = isDefault ? "default" : formId.trim();
        if (!isDefault) {
          if (
            !cleanId ||
            cleanId === "default" ||
            cleanId === "new" ||
            !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(cleanId)
          ) {
            throw new Error(
              cleanId === "default" || cleanId === "new"
                ? "deployment_id_reserved"
                : "invalid_deployment_id",
            );
          }
        }
        const [model, model_version] = formModelKey.split("@");
        if (!model) throw new Error("chooseModel");

        if (
          formKvCache.trim() &&
          !/^\d+(?:MiB|GiB|tokens)$/.test(formKvCache.trim())
        ) {
          throw new Error("invalid_kv_cache");
        }
        if (formIdleMinutes < 0 || formIdleMinutes > 1440) {
          throw new Error("invalid_idle_minutes");
        }

        const existingRunning =
          editingDep &&
          (editingDep.status.state === "running" ||
            editingDep.status.state === "loading");
        if (existingRunning && deployAndStart) {
          const ok = await confirmAction({
            message: en
              ? `Deployment "${cleanId}" is currently running. Restart it with the new configuration?`
              : `部署实例「${cleanId}」正在运行，是否重启并应用新配置？`,
            lang: uiLang,
          });
          if (!ok) return;
        }

        const tuning = {
          context: Number(formContext) || 0,
          sequences: Number(formSequences) || 0,
          gpu_layers: Number(formGpuLayers) || 0,
          gpu_memory_utilization: formGpuUtil,
          kv_cache: formKvCache.trim(),
          isq: formIsq,
          batch_tokens: Number(formBatchTokens) || 0,
        };

        const matchedAsset = installedModels.find(
          (m) =>
            m.id === model && (!model_version || m.version === model_version),
        );

        if (deployAndStart) {
          try {
            await api("/api/v1/deployments/prepare", {
              id: isDefault ? "" : cleanId,
              model,
              model_version: model_version || "",
              repository: matchedAsset?.repository || "",
              backend: formBackend,
              recommend: formRecommend,
              start: true,
              restart: Boolean(existingRunning),
              auto_start: formAutoStart,
              idle_minutes: Number(formIdleMinutes) || 0,
              tuning,
            }, { trace });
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
          if (isCreateMode) {
            onNavigateHash("#instances");
          }
          return;
        } else if (isDefault) {
          await api("/api/v1/settings", {
            ...(model !== editingDep.model || (model_version || "") !== (editingDep.model_version || "")
              ? { model, model_version: model_version || "" } : {}),
            backend: formBackend,
            auto_start: formAutoStart,
            idle_minutes: Number(formIdleMinutes) || 0,
          }, { trace });
          toast(
            en ? "Saved default deployment." : "已保存默认实例配置。",
            "success",
          );
        } else {
          await api("/api/v1/deployments", {
            id: cleanId,
            model,
            model_version: model_version || "",
            backend: formBackend,
            auto_start: formAutoStart,
            idle_minutes: Number(formIdleMinutes) || 0,
            tuning,
          }, { trace });
          toast(
            en ? `Saved deployment ${cleanId}.` : `已保存部署实例 ${cleanId}。`,
            "success",
          );
        }
        await onRefresh(trace);
        onNavigateHash("#instances");
      }),
    );

  // --- Detail / Create View ---
  if (isCreateMode || editingDep) {
    const isDefault = editingDep?.default === true;
    const isRunningNow =
      editingDep &&
      (editingDep.status.state === "running" ||
        editingDep.status.state === "starting" ||
        editingDep.status.state === "loading");
    const cap = capabilities?.features || {};
    const editingPrepOp = editingDep
      ? pickDeploymentPrepareOp(data.operations, editingDep)
      : undefined;
    const editingPrepRunning = editingPrepOp?.state === "running";
    const missingAssetsForStart = !hasEngine || !hasModels;
    const missingReason = !hasEngine && !hasModels
      ? en
        ? "Download the inference runtime and a local model before deploying."
        : "请先前往「模型与运行时」下载推理运行时和本地模型。"
      : !hasEngine
        ? en
          ? "Download the inference runtime before deploying."
          : "请先前往「模型与运行时」下载推理运行时。"
        : en
          ? "Download at least one local model before deploying."
          : "请先前往「模型与运行时」下载至少一个本地模型。";

    return (
      <section class="panel mg-section">
        <PageHeader
          title={isCreateMode
                ? en
                  ? "New Deployment"
                  : "新建部署实例"
                : getDeploymentDisplayName(editingDep!, en)}
          meta={<>{isDefault && editingDep?.model ? (
              <span class="hint">{editingDep.model}</span>
            ) : null}</>}
          actions={<><Button
            variant="ghost"
            size="sm"
            icon={<IconArrowLeft size={14} />}
            onClick={() => onNavigateHash("#instances")}
          >
            {en ? "Back to Deployments" : "返回部署列表"}
          </Button></>}
        />

        <FeedbackBanner scope="dep-editor" lang={uiLang} />

        {missingAssetsForStart ? (
          <div class="feedback-banner" data-tone="warning" role="status">
            <div class="feedback-banner-row">
              <div class="feedback-banner-content">{missingReason}</div>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onNavigateHash("#models")}
              >
                {en ? "Go to Models & Runtime" : "去模型与运行时下载"}
              </Button>
            </div>
          </div>
        ) : null}

        {editingPrepOp && editingPrepOp.state !== "success" ? (
          <OperationProgress
            op={editingPrepOp}
            kindLabel={formatOperationKind("prepare", uiLang)}
            lang={uiLang}
            busyCancel={store.isBusy(`op:cancel:${editingPrepOp.id}`)}
            busyRetry={store.isBusy(`op:retry:${editingPrepOp.id}`)}
            onCancel={
              editingPrepOp.state === "running"
                ? () => void handleCancelOp(editingPrepOp, "dep-editor")
                : undefined
            }
            onRetry={
              editingPrepOp.prepare &&
              (editingPrepOp.state === "failed" ||
                editingPrepOp.state === "interrupted" ||
                editingPrepOp.state === "cancelled")
                ? () => void handleRetryPrepare(editingPrepOp, "dep-editor")
                : undefined
            }
          />
        ) : null}

        {isRunningNow ? (
          <div class="feedback-banner" data-tone="info" role="status">
            {en
              ? "This deployment is currently running. Use 'Deploy & Restart' to apply changes seamlessly."
              : "该实例正在运行中：点击「部署并重启生效」可平滑应用新参数。"}
          </div>
        ) : null}

        <SettingGroup
          title={en ? "Model & Runtime Policy" : "模型选择与运行策略"}
          actions={
            <Button
              size="sm"
              busy={store.isBusy("dep-form:recommend")}
              disabled={!formModelKey}
              title={
                !formModelKey
                  ? en
                    ? "Select an installed model first"
                    : "请先选择本地模型"
                  : undefined
              }
              onClick={handleRecommend}
            >
              {en ? "Auto-recommend" : "按本机硬件自动推荐"}
            </Button>
          }
        >
          <SettingRow
            title={en ? "Deployment ID" : "部署实例 ID"}
            description={
              isCreateMode
                ? en
                  ? "Letters, digits, '.', '_', or '-' (not 'default' or 'new')"
                  : "以字母或数字开头，供轻译或 OpenAI 客户端按名调用"
                : en
                  ? "Identifier used in model parameter"
                  : "客户端调用标识"
            }
            controlWidth="wide"
          >
            <TextInput
              placeholder="translation-fast"
              disabled={!isCreateMode}
              value={isDefault ? "default" : formId}
              onValueInput={(v) => setFormId(v)}
            />
          </SettingRow>

          <SettingRow
            title={en ? "Installed Model" : "绑定本地模型"}
            controlWidth="wide"
          >
            <Select
              value={formModelKey}
              options={
                installedModels.length > 0
                  ? installedModels.map((m) => ({
                      value: `${m.id}@${m.version}`,
                      label: `${m.id} (${formatBytes(m.size, uiLang)} · ${m.version.slice(0, 8)})`,
                    }))
                  : [
                      {
                        value: formModelKey || "",
                        label: formModelKey
                          ? `${formModelKey}（${en ? "Not installed" : "未安装"}）`
                          : en
                            ? "No models installed yet"
                            : "尚未安装模型（请先前往模型库下载）",
                      },
                    ]
              }
              onValueChange={(v) => setFormModelKey(v)}
            />
          </SettingRow>

          <SettingRow
            title={en ? "Acceleration Backend" : "推理加速后端"}
            controlWidth="medium"
          >
            <Select
              value={formBackend}
              options={getBackendOptions(locale, data.platform)}
              onValueChange={(v) => {
                setFormBackend(v);
                void loadCapabilities(v);
              }}
            />
          </SettingRow>

          <SettingRow
            title={en ? "Idle Auto-Unload (minutes)" : "空闲自动卸载（分钟）"}
            description={
              en ? "0 keeps model resident in memory" : "填 0 表示常驻不自动释放"
            }
            controlWidth="narrow"
          >
            <NumberStepper
              en={en} name={en ? "Idle auto-unload" : "空闲自动卸载"} unit={en ? "min" : "分钟"}
              min={0}
              max={1440}
              value={formIdleMinutes}
              onValueInput={(v) => setFormIdleMinutes(Number(v) || 0)}
            />
          </SettingRow>

          <SettingRow
            title={en ? "Auto-Start on Request" : "按需自动唤醒"}
            description={
              en
                ? "Automatically load model when API requests arrive"
                : "收到轻译或 API 请求时自动拉起此实例"
            }
          >
            <Switch
              checked={formAutoStart}
              onChange={(c) => setFormAutoStart(c)}
            />
          </SettingRow>

          <SettingRow
            title={en ? "Hardware Memory Guardrails" : "启动时显存保护校准"}
            description={
              en
                ? "Auto-adjust tuning parameters to fit available RAM/VRAM"
                : "部署启动时自动根据可用内存/显存保护性校准参数"
            }
          >
            <Switch
              checked={formRecommend}
              onChange={(c) => setFormRecommend(c)}
            />
          </SettingRow>
        </SettingGroup>

        {recommendation ? (
          <div class="feedback-banner" data-tone="info">
            <strong>
              {en
                ? `Recommended: ${recommendation.backend.toUpperCase()} · Est. footprint ${formatBytes(recommendation.estimated_bytes, uiLang)}`
                : `硬件推荐：${recommendation.backend.toUpperCase()} · 预计常驻 ${formatBytes(recommendation.estimated_bytes, uiLang)}（加载峰值 ${formatBytes(recommendation.estimated_loading_bytes, uiLang)}）`}
            </strong>
            {recommendation.warnings.length > 0 ? (
              <div class="hint" style={{ marginTop: "4px" }}>
                {recommendation.warnings
                  .map((w) => resolveError(w, uiLang).message)
                  .join(" ")}
              </div>
            ) : null}
          </div>
        ) : null}

        {!isDefault ? (
          <Disclosure
            summary={
              en
                ? "Advanced Inference Tuning (Context, KV Cache, ISQ)"
                : "高级推理调优（上下文长度、KV Cache、加载量化 ISQ）"
            }
          >
            <div class="grid-3">
              <NumberStepper
                label={en ? "Max Context Tokens" : "最大上下文长度（0 默认）"}
                en={en}
                min={0}
                max={1048576}
                value={formContext}
                onValueInput={(v) => setFormContext(Number(v) || 0)}
              />
              <NumberStepper
                label={en ? "Max Concurrent Sequences" : "最大并发序列数"}
                en={en}
                min={0}
                max={4096}
                value={formSequences}
                onValueInput={(v) => setFormSequences(Number(v) || 0)}
              />
              <Select
                label={
                  en ? "In-Situ Quantization (ISQ)" : "safetensors 加载量化"
                }
                value={formIsq}
                options={[
                  {
                    value: "",
                    label: en ? "None (GGUF native)" : "不启用（GGUF 原生）",
                  },
                  { value: "Q4K", label: "Q4K" },
                  { value: "Q6K", label: "Q6K" },
                  { value: "Q8_0", label: "Q8_0" },
                ]}
                onValueChange={(v) => setFormIsq(v)}
              />
              <NumberStepper
                label={en ? "GPU Offload Layers" : "GPU 加载层数（0 自动）"}
                en={en}
                min={0}
                disabled={cap.gpu_layers === false || formBackend === "cpu"}
                value={formGpuLayers}
                onValueInput={(v) => setFormGpuLayers(Number(v) || 0)}
              />
              <Slider
                label={en ? "GPU Utilization (0–1)" : "显存占用比例（0–1）"}
                min={0}
                max={1}
                step={0.05}
                disabled={
                  cap.gpu_memory_utilization === false || formBackend === "cpu"
                }
                value={formGpuUtil}
                onValueInput={(v) => setFormGpuUtil(v)}
              />
              <TextInput
                label={en ? "KV Cache Limit" : "KV Cache 上限（如 512MiB）"}
                placeholder="512MiB"
                disabled={cap.kv_cache === false || formBackend === "cpu"}
                value={formKvCache}
                onValueInput={(v) => setFormKvCache(v)}
              />
            </div>
          </Disclosure>
        ) : null}

        <div class="actions">
          <Button
            variant="primary"
            busy={store.isBusy("dep-form:prepare")}
            disabled={missingAssetsForStart || editingPrepRunning}
            title={
              missingAssetsForStart
                ? missingReason
                : editingPrepRunning
                  ? en
                    ? "Preparation is already in progress"
                    : "该实例正在准备中"
                  : undefined
            }
            onClick={() => void handleSaveDeployment(true)}
          >
            {editingPrepRunning
              ? en
                ? "Preparing…"
                : "正在准备…"
              : isRunningNow
                ? en
                  ? "Deploy & Restart"
                  : "部署并重启生效"
                : en
                  ? "Deploy & Start"
                  : "保存并立即启动"}
          </Button>
          <Button
            busy={store.isBusy("dep-form:save")}
            disabled={Boolean(isRunningNow) || editingPrepRunning || !formModelKey}
            title={
              isRunningNow
                ? en
                  ? "This deployment is running. Use 'Deploy & Restart' to apply changes."
                  : "实例正在运行，请使用「部署并重启生效」应用修改"
                : !formModelKey
                  ? missingReason
                  : undefined
            }
            onClick={() => void handleSaveDeployment(false)}
          >
            {en ? "Save Configuration Only" : "仅保存配置"}
          </Button>
          <Button variant="ghost" onClick={() => onNavigateHash("#instances")}>
            {en ? "Cancel" : "取消"}
          </Button>
        </div>
      </section>
    );
  }

  // --- Deployments List View ---
  const qLower = searchQuery.trim().toLowerCase();
  const filteredDeployments = data.deployments.filter((d) => {
    if (statusFilter !== "all" && d.status.state !== statusFilter) {
      return false;
    }
    if (!qLower) return true;
    return (
      d.id.toLowerCase().includes(qLower) ||
      (d.model || "").toLowerCase().includes(qLower) ||
      (d.backend || "").toLowerCase().includes(qLower)
    );
  });

  return (
    <section class="panel mg-section">
      <PageHeader
        title={en ? "Deployments" : "部署实例"}
        meta={<><Badge tone="neutral">{data.deployments.length}</Badge></>}
        actions={<><Button
            variant="primary"
            size="sm"
            icon={<IconPlus size={14} />}
            onClick={() => onNavigateHash("#instances/new")}
          >
            {en ? "New Deployment" : "新建部署实例"}
          </Button>
          <Button
            size="sm"
            icon={<IconBox size={14} />}
            onClick={() => onNavigateHash("#models")}
          >
            {en ? "Models & Runtime" : "模型库"}
          </Button></>}
      />

      <FeedbackBanner scope="deployments" lang={uiLang} />

      <div class="mg-filter-bar">
        <SearchInput
          en={en}
          placeholder={
            en
              ? "Filter by ID, model, or backend…"
              : "搜索部署 ID、模型名称或后端…"
          }
          value={searchQuery}
          onValueInput={(v) => setSearchQuery(v)}
        />
        <div style={{ width: "160px" }}>
          <Select
            value={statusFilter}
            options={[
              { value: "all", label: en ? "All states" : "全部状态" },
              {
                value: "running",
                label: formatRuntimeState(locale, "running"),
              },
              {
                value: "loading",
                label: formatRuntimeState(locale, "loading"),
              },
              {
                value: "starting",
                label: formatRuntimeState(locale, "starting"),
              },
              {
                value: "stopped",
                label: formatRuntimeState(locale, "stopped"),
              },
              {
                value: "stopping",
                label: formatRuntimeState(locale, "stopping"),
              },
              { value: "failed", label: formatRuntimeState(locale, "failed") },
              {
                value: "cooldown",
                label: formatRuntimeState(locale, "cooldown"),
              },
            ]}
            onValueChange={(v) => setStatusFilter(v)}
          />
        </div>
      </div>

      <SettingGroup padded>
        <DataList
          items={filteredDeployments}
          getKey={(d) => d.id}
          emptyMessage={
            en
              ? "No deployments match the current filter."
              : "没有匹配筛选条件的部署实例。"
          }
          lang={uiLang}
          renderItem={(d) => {
            const badge = effectiveStatusBadge(d);
            const prepOp = pickDeploymentPrepareOp(data.operations, d);
            const fallbackOp = pickDeploymentFallbackOp(data.operations, d);
            const isPrepRunning = prepOp?.state === "running";
            const isFallbackRunning = fallbackOp?.state === "running";
            const st = d.status.state;
            const isRunning = st === "running";
            const isTransitioning = st === "starting" || st === "loading";
            const isBusyRow =
              isPrepRunning ||
              isFallbackRunning ||
              store.isBusy(`dep:${d.id}:start`) ||
              store.isBusy(`dep:${d.id}:stop`) ||
              store.isBusy(`dep:${d.id}:restart`) ||
              store.isBusy(`dep:${d.id}:delete`) ||
              store.isBusy(`dep:${d.id}:rollback`);
            const sample = testResults[d.id];
            const displayName = getDeploymentDisplayName(d, en);

            return (
              <div style={{ width: "100%" }}>
                <div class="split-head">
                  <div>
                    <div
                      style={{
                        display: "flex",
                        gap: "8px",
                        alignItems: "center",
                        flexWrap: "wrap",
                      }}
                    >
                      <strong>{displayName}</strong>
                      <Badge tone={badge.tone}>{badge.text}</Badge>
                    </div>
                    <p class="hint" style={{ margin: "4px 0 0" }}>
                      {[
                        d.default
                          ? d.model || ""
                          : d.model && d.model !== d.id
                            ? d.model
                            : "",
                        formatBackend(locale, d.status.backend || d.backend),
                        d.auto_start
                          ? en
                            ? "Auto-start"
                            : "按需自启"
                          : en
                            ? "Manual"
                            : "手动启动",
                        d.idle_minutes > 0
                          ? en
                            ? `Idle ${d.idle_minutes} min`
                            : `空闲 ${d.idle_minutes} 分钟释放`
                          : en
                            ? "Keep warm"
                            : "常驻",
                        en
                          ? `Requests ${d.status.requests ?? 0}`
                          : `请求 ${d.status.requests ?? 0}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>

                  <div class="actions" style={{ margin: 0 }}>
                    {!isRunning && !isTransitioning && !isPrepRunning ? (
                      !runtimeReady ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => onNavigateHash("#models")}
                        >
                          {en ? "Get runtime & model" : "去模型与运行时下载"}
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={<IconPlay size={12} />}
                          busy={store.isBusy(`dep:${d.id}:start`)}
                          disabled={isBusyRow}
                          onClick={() => void handleDeploymentRuntime(d, "start")}
                        >
                          {st === "cooldown"
                            ? en
                              ? "Retry"
                              : "重试"
                            : en
                              ? "Start"
                              : "启动"}
                        </Button>
                      )
                    ) : null}
                    {isRunning || isTransitioning ? (
                      <Button
                        size="sm"
                        variant="danger"
                        icon={<IconSquare size={12} />}
                        busy={store.isBusy(`dep:${d.id}:stop`)}
                        onClick={() => void handleDeploymentRuntime(d, "stop")}
                      >
                        {isTransitioning
                          ? en
                            ? "Abort"
                            : "中止"
                          : en
                            ? "Stop"
                            : "停止"}
                      </Button>
                    ) : null}
                    {isRunning ? (
                      <Button
                        size="sm"
                        icon={<IconRefresh size={12} />}
                        busy={store.isBusy(`dep:${d.id}:restart`)}
                        disabled={isBusyRow}
                        onClick={() =>
                          void handleDeploymentRuntime(d, "restart")
                        }
                      >
                        {en ? "Restart" : "重启"}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      busy={store.isBusy(`dep:${d.id}:test`)}
                      disabled={!runtimeReady || isTransitioning || isPrepRunning}
                      title={
                        !runtimeReady
                          ? en
                            ? "Download runtime and model first"
                            : "请先前往「模型与运行时」下载运行时和模型"
                          : isTransitioning || isPrepRunning
                            ? en
                              ? "Wait until this instance finishes preparing"
                              : "等待实例准备或启动完成后再测试"
                            : undefined
                      }
                      onClick={() => void handleTestDeployment(d)}
                    >
                      {en ? "Test" : "测试"}
                    </Button>
                    <Button
                      size="sm"
                      onClick={() =>
                        onNavigateHash(
                          `#instances/${encodeURIComponent(d.id)}`,
                        )
                      }
                    >
                      {en ? "Configure" : "配置"}
                    </Button>
                    {d.previous_model ? (
                      <Button
                        size="sm"
                        busy={store.isBusy(`dep:${d.id}:rollback`)}
                        disabled={isRunning || isTransitioning || isBusyRow}
                        title={
                          isRunning || isTransitioning
                            ? resolveError("stop_before_switch", uiLang).message
                            : undefined
                        }
                        onClick={() => void handleRollbackDeployment(d)}
                      >
                        {en ? "Roll back" : "切回上一模型"}
                      </Button>
                    ) : null}
                    {!d.default ? (
                      <Button
                        size="sm"
                        variant="danger"
                        icon={<IconTrash size={12} />}
                        busy={store.isBusy(`dep:${d.id}:delete`)}
                        disabled={isRunning || isTransitioning || isBusyRow}
                        title={
                          isRunning || isTransitioning
                            ? resolveError("stop_before_switch", uiLang).message
                            : undefined
                        }
                        onClick={() => void handleDeleteDeployment(d)}
                      >
                        {en ? "Delete" : "移除"}
                      </Button>
                    ) : null}
                  </div>
                </div>

                {prepOp && prepOp.state !== "success" ? (
                  <div style={{ marginTop: "6px", marginBottom: "10px" }}>
                    <OperationProgress
                      op={prepOp}
                      kindLabel={formatOperationKind("prepare", uiLang)}
                      compact
                      hideHeader
                      lang={uiLang}
                      busyCancel={store.isBusy(`op:cancel:${prepOp.id}`)}
                      busyRetry={store.isBusy(`op:retry:${prepOp.id}`)}
                      onCancel={
                        prepOp.state === "running"
                          ? () => void handleCancelOp(prepOp, "deployments")
                          : undefined
                      }
                      onRetry={
                        prepOp.prepare &&
                        (prepOp.state === "failed" ||
                          prepOp.state === "interrupted" ||
                          prepOp.state === "cancelled")
                          ? () => void handleRetryPrepare(prepOp, "deployments")
                          : undefined
                      }
                    />
                  </div>
                ) : null}

                {fallbackOp && fallbackOp.state !== "success" ? (
                  <div style={{ marginTop: "6px", marginBottom: "10px" }}>
                    <OperationProgress
                      op={fallbackOp}
                      kindLabel={formatOperationKind("fallback_cpu", uiLang)}
                      compact
                      hideHeader
                      lang={uiLang}
                      busyCancel={store.isBusy(`op:cancel:${fallbackOp.id}`)}
                      onCancel={
                        fallbackOp.state === "running"
                          ? () => void handleCancelOp(fallbackOp, "deployments")
                          : undefined
                      }
                    />
                  </div>
                ) : null}

                {d.status.warning && runtimeReady ? (
                  <div
                    class="feedback-banner"
                    data-tone="warning"
                    role="status"
                    style={{ marginTop: "8px", marginBottom: 0 }}
                  >
                    <div class="feedback-banner-row">
                      <div class="feedback-banner-content">
                        <span>{resolveError(d.status.warning, uiLang).message}</span>
                      </div>
                    </div>
                  </div>
                ) : null}

                {d.status.error && runtimeReady ? (
                  <div
                    class="feedback-banner"
                    data-tone="error"
                    style={{ marginTop: "10px", marginBottom: 0 }}
                  >
                    <div class="feedback-banner-row">
                      <div class="feedback-banner-content">
                        <span>{resolveError(d.status.error, uiLang).message}</span>
                        {d.backend !== "cpu" ? (
                          <>
                            {" "}
                            <Button
                              size="sm"
                              variant="ghost"
                              busy={store.isBusy(`dep:${d.id}:fallback-cpu`)}
                              onClick={() =>
                                void handleDeploymentRuntime(d, "fallback-cpu")
                              }
                            >
                              {en ? "Use CPU" : "改用 CPU"}
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </div>
                    {d.status.last_failure?.log_tail || d.status.detail ? (
                      <details class="feedback-details">
                        <summary>
                          <span>{en ? "Crash log tail" : "展开最后日志输出"}</span>
                          <IconChevronRight size={14} class="ds-chevron" />
                        </summary>
                        <div class="ds-disclosure-body">
                          <pre>
                            {d.status.last_failure?.log_tail || d.status.detail}
                          </pre>
                        </div>
                      </details>
                    ) : null}
                  </div>
                ) : sample ? (
                  <p
                    class="hint"
                    style={{ marginTop: "8px", color: "var(--color-accent)" }}
                  >
                    {en
                      ? `✓ Verified (${sample.latencyMs} ms): "${sample.sample}"`
                      : `✓ 推理测试通过（${sample.latencyMs} ms）：「${sample.sample}」`}
                  </p>
                ) : null}

                <Disclosure
                  summary={
                    en
                      ? "Connection ID, WebUI & Engine Logs"
                      : "调用标识、WebUI 与引擎日志"
                  }
                >
                  <div style={{ display: "grid", gap: "10px" }}>
                    <CopyField
                      label={
                        en
                          ? "Qingyi Local Model / Deployment ID"
                          : "填入轻译「本地模型」的标识"
                      }
                      value={d.default ? d.model : d.id}
                      lang={uiLang}
                    />
                    <div class="actions" style={{ margin: 0 }}>
                      <Button
                        size="sm"
                        icon={<IconRefresh size={12} />}
                        busy={store.isBusy(`dep:${d.id}:logs`)}
                        onClick={() => void handleLoadEngineLogs(d)}
                      >
                        {en ? "Load Engine Logs" : "读取引擎日志"}
                      </Button>
                      {isRunning ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<IconExternalLink size={12} />}
                          onClick={async () => {
                            const target = d.default ? "" : d.id;
                            if (isDesktopMode) {
                              await nativeCommand("open-ui", target);
                            } else {
                              window.open(
                                target
                                  ? `/ui?instance=${encodeURIComponent(target)}`
                                  : "/ui",
                                "_blank",
                                "noopener,noreferrer",
                              );
                            }
                          }}
                        >
                          {en ? "Open WebUI" : "打开此实例 WebUI"}
                        </Button>
                      ) : null}
                    </div>
                    {engineLogs[d.id] ? (
                      <pre
                        style={{
                          maxHeight: "220px",
                          overflow: "auto",
                          margin: 0,
                        }}
                      >
                        {engineLogs[d.id]}
                      </pre>
                    ) : null}
                  </div>
                </Disclosure>
              </div>
            );
          }}
        />
      </SettingGroup>
    </section>
  );
}
