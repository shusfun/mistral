import { useEffect, useRef, useState } from "preact/hooks";
import {
  Button,
  Disclosure,
  FeedbackBanner,
  NumberStepper,
  Select,
  Switch,
  TextInput,
  createRequestGate,
  feedbackStore,
  formatBytes,
  resolveError,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import { api } from "../../api";
import { OperationProgress } from "../../components/OperationProgress";
import {
  getDeploymentDisplayName,
  pickDeploymentPrepareOp,
} from "../../deployment-ops";
import { toUiLang, type ManagerLocale } from "../../i18n";
import { resolveTaskTriggerError } from "../../long-task";
import { formatOperationKind } from "../../operation-labels";
import type {
  CapabilitiesResponse,
  CatalogAsset,
  DeploymentView,
  OperationItem,
  RecommendationResponse,
  RouteId,
  StatusResponse,
} from "../../types";
import { humanizeModelName } from "../../model-names";
import { Drawer } from "../../ui/overlays";
import { FaultBanner } from "../../ui/fault-banner";
import { getBackendOptions } from "./device-view";
import { InstanceAdvancedTuning } from "./InstanceAdvancedTuning";
import { submitInstanceForm } from "./instance-submit";
import {
  createInstanceFormSnapshot,
  isInstanceFormDirty,
  validateInstanceForm,
  type InstanceFormErrors,
  type InstanceFormValues,
} from "./instances-view";

export function InstanceDrawer({
  open,
  hidden = false,
  isCreateMode,
  editingDep,
  data,
  installedModels,
  locale,
  onClose,
  onRefresh,
  onNavigate,
}: {
  open: boolean;
  hidden?: boolean;
  isCreateMode: boolean;
  editingDep: DeploymentView | null;
  data: StatusResponse;
  installedModels: CatalogAsset[];
  locale: ManagerLocale;
  onClose: () => void;
  onRefresh: (trace?: string) => Promise<void>;
  onNavigate: (route: RouteId, subPath?: string) => void;
}) {
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const hasEngine = Boolean(data.settings.engine);
  const hasModels = installedModels.length > 0;
  const defaultIdleMinutes = data.settings.idle_minutes ?? 30;
  const isDefault = !isCreateMode && editingDep?.default === true;

  const [snapshot, setSnapshot] = useState<InstanceFormValues | null>(null);
  const [form, setForm] = useState<InstanceFormValues>(() =>
    createInstanceFormSnapshot({
      isCreateMode,
      editingDep,
      installedModels,
      defaultBackend: data.settings.backend || "auto",
      defaultIdleMinutes,
    }),
  );
  const [fieldErrors, setFieldErrors] = useState<InstanceFormErrors>({});
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(null);
  const [recommendation, setRecommendation] = useState<RecommendationResponse | null>(null);

  const capGateRef = useRef(createRequestGate());
  const recGateRef = useRef(createRequestGate());
  const sessionKeyRef = useRef<string>("");

  const loadCapabilities = async (backend: string, silent = true) => {
    const ticket = capGateRef.current.next();
    try {
      const res = await api<CapabilitiesResponse>(
        `/api/v1/capabilities?backend=${encodeURIComponent(backend)}`,
        undefined,
        { signal: ticket.signal, silent },
      );
      if (ticket.isCurrent()) setCapabilities(res);
    } catch {
      // ignore aborted or transient capability check
    }
  };

  useEffect(() => {
    if (!open) {
      sessionKeyRef.current = "";
      return;
    }
    const nextKey = isCreateMode ? "__create__" : editingDep?.id || "";
    if (sessionKeyRef.current === nextKey) return;
    sessionKeyRef.current = nextKey;

    const initial = createInstanceFormSnapshot({
      isCreateMode,
      editingDep,
      installedModels,
      defaultBackend: data.settings.backend || "auto",
      defaultIdleMinutes,
    });
    setSnapshot(initial);
    setForm(initial);
    setFieldErrors({});
    setRecommendation(null);
    feedbackStore.clearBanner("dep-editor");
    void loadCapabilities(initial.backend, true);
  }, [open, isCreateMode, editingDep?.id]);

  const dirty = open && isInstanceFormDirty(snapshot, form);
  const isRunningNow =
    editingDep &&
    (editingDep.status.state === "running" ||
      editingDep.status.state === "starting" ||
      editingDep.status.state === "loading");
  const editingPrepOp = editingDep
    ? pickDeploymentPrepareOp(data.operations, editingDep)
    : undefined;
  const editingPrepRunning = editingPrepOp?.state === "running";
  const missingAssetsForStart = !hasEngine || !hasModels;
  const missingReason = !hasEngine && !hasModels
    ? en
      ? "Download the inference runtime and a local model in Model Library first."
      : "请先在「模型库」下载推理运行时和本地模型。"
    : !hasEngine
      ? en
        ? "Download the inference runtime in Model Library first."
        : "请先在「模型库」下载推理运行时。"
      : en
        ? "Download at least one local model in Model Library first."
        : "请先在「模型库」下载至少一个本地模型。";

  const updateField = <K extends keyof InstanceFormValues>(
    key: K,
    val: InstanceFormValues[K],
  ) => {
    setForm((prev) => ({ ...prev, [key]: val }));
    if (key === "id" || key === "modelKey" || key === "kvCache" || key === "idleMinutes") {
      setFieldErrors((prev) => ({ ...prev, [key]: undefined }));
    }
  };

  const handleCancelOp = (op: OperationItem) =>
    runTracked({ key: `op:cancel:${op.id}`, scope: "dep-editor", lang: uiLang }, async () => {
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefresh();
    });

  const handleRetryPrepare = (op: OperationItem) =>
    runTracked({ key: `op:retry:${op.id}`, scope: "dep-editor", lang: uiLang }, async () => {
      if (!op.prepare) return;
      try {
        feedbackStore.clearBanner("dep-editor");
        await api("/api/v1/deployments/prepare", op.prepare);
        await onRefresh();
      } catch (err) {
        const resolved = resolveTaskTriggerError(err, uiLang);
        if (!resolved.cancelled) {
          feedbackStore.setBanner("dep-editor", {
            tone: "error",
            message: resolved.message,
            detail: resolved.detail,
          });
        }
      }
    });

  const handleRecommend = () =>
    runTracked({ key: "dep-form:recommend", scope: "dep-editor", lang: uiLang }, async () => {
      const [mId, mVer] = form.modelKey.split("@");
      if (!mId) {
        setFieldErrors((prev) => ({
          ...prev,
          modelKey: en ? "Select a local model first." : "请先选择本地模型。",
        }));
        return;
      }
      const ticket = recGateRef.current.next();
      const rec = await api<RecommendationResponse>(
        `/api/v1/recommend?model=${encodeURIComponent(mId)}&version=${encodeURIComponent(mVer || "")}`,
        undefined,
        { signal: ticket.signal },
      );
      if (!ticket.isCurrent()) return;
      setRecommendation(rec);
      setForm((prev) => ({
        ...prev,
        backend: rec.backend,
        context: rec.tuning.context ?? prev.context,
        sequences: rec.tuning.sequences ?? prev.sequences,
        isq: rec.tuning.isq !== undefined ? rec.tuning.isq : prev.isq,
      }));
      await loadCapabilities(rec.backend, false);
      toast(
        en
          ? `Applied recommended ${rec.backend.toUpperCase()} configuration.`
          : `已填入推荐的 ${rec.backend.toUpperCase()} 参数。`,
        "success",
      );
    });

  const handleSave = (deployAndStart: boolean) => {
    const errors = validateInstanceForm(form, { isDefault, lang: uiLang });
    setFieldErrors(errors);
    if (errors.id || errors.modelKey || errors.kvCache || errors.idleMinutes) {
      return;
    }

    void runTracked(
      {
        key: deployAndStart ? "dep-form:prepare" : "dep-form:save",
        scope: "dep-editor",
        lang: uiLang,
      },
      () =>
        submitInstanceForm({
          form,
          isDefault,
          editingDep,
          installedModels,
          deployAndStart,
          uiLang,
          onRefresh,
          onClose,
        }),
    );
  };

  const title = isCreateMode
    ? en
      ? "New instance"
      : "新建实例"
    : editingDep
      ? getDeploymentDisplayName(editingDep, en)
      : en
        ? "Configure instance"
        : "配置实例";

  const modelOptions =
    installedModels.length > 0
      ? installedModels.map((m) => ({
          value: `${m.id}@${m.version}`,
          label: `${humanizeModelName(m.id, uiLang)}（${formatBytes(m.size, uiLang)}）`,
        }))
      : [
          {
            value: form.modelKey || "",
            label: form.modelKey
              ? `${form.modelKey}（${en ? "Not installed" : "未安装"}）`
              : en
                ? "No models installed yet"
                : "尚未安装模型",
          },
        ];

  return (
    <Drawer
      open={open}
      hidden={hidden}
      title={title}
      description={
        isDefault && editingDep?.model
          ? editingDep.model
          : en
            ? "Changes take effect after saving."
            : "修改后点击「保存」生效。"
      }
      dirty={dirty}
      lang={uiLang}
      width={480}
      onClose={onClose}
      footer={(requestCancel) => (
        <div class="lm-drawer-foot">
          <Button variant="ghost" onClick={requestCancel}>
            {en ? "Cancel" : "取消"}
          </Button>
          <Button
            variant="secondary"
            busy={store.isBusy("dep-form:prepare")}
            disabled={missingAssetsForStart || editingPrepRunning}
            title={missingAssetsForStart ? missingReason : undefined}
            onClick={() => handleSave(true)}
          >
            {editingPrepRunning
              ? en
                ? "Preparing…"
                : "正在准备…"
              : isRunningNow
                ? en
                  ? "Save & restart"
                  : "保存并重启"
                : en
                  ? "Save & start"
                  : "保存并启动"}
          </Button>
          <Button
            variant="primary"
            busy={store.isBusy("dep-form:save")}
            disabled={editingPrepRunning}
            onClick={() => handleSave(false)}
          >
            {en ? "Save" : "保存"}
          </Button>
        </div>
      )}
    >
      <div class="lm-drawer-form">
        <FeedbackBanner scope="dep-editor" lang={uiLang} />

        {missingAssetsForStart ? (
          <FaultBanner
            tone="attention"
            reason={missingReason}
            action={{
              label: en ? "Go to Model Library" : "去模型库下载",
              onClick: () => {
                onClose();
                onNavigate("local-models", "models");
              },
            }}
          />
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
                ? () => void handleCancelOp(editingPrepOp)
                : undefined
            }
            onRetry={
              editingPrepOp.prepare &&
              (editingPrepOp.state === "failed" ||
                editingPrepOp.state === "interrupted" ||
                editingPrepOp.state === "cancelled")
                ? () => void handleRetryPrepare(editingPrepOp)
                : undefined
            }
          />
        ) : null}

        <TextInput
          label={en ? "Instance ID" : "实例 ID"}
          placeholder="translation-fast"
          disabled={!isCreateMode}
          value={isDefault ? "default" : form.id}
          error={fieldErrors.id}
          onValueInput={(v) => updateField("id", v)}
        />

        <div class="lm-field-stack">
          <Select
            label={en ? "Local model" : "绑定模型"}
            value={form.modelKey}
            options={modelOptions}
            onValueChange={(v) => updateField("modelKey", v)}
          />
          {fieldErrors.modelKey ? (
            <span class="lm-field-error" role="alert">
              {fieldErrors.modelKey}
            </span>
          ) : null}
        </div>

        <Select
          label={en ? "Acceleration backend" : "加速后端"}
          value={form.backend}
          options={getBackendOptions(locale, data.platform)}
          onValueChange={(v) => {
            updateField("backend", v);
            void loadCapabilities(v);
          }}
        />

        <div class="lm-field-stack">
          <NumberStepper
            label={en ? "Idle auto-stop (minutes)" : "空闲自动停止（分钟）"}
            en={en}
            unit={en ? "min" : "分钟"}
            min={0}
            max={1440}
            value={form.idleMinutes}
            error={fieldErrors.idleMinutes}
            onValueInput={(v) => updateField("idleMinutes", Number(v))}
          />
          {form.idleMinutes === 0 ? (
            <span class="hint">
              {en ? "Resident — will not auto-stop" : "常驻，不自动停止"}
            </span>
          ) : null}
        </div>

        <div class="lm-switch-row">
          <span>{en ? "Auto-start on request" : "按需自动唤醒"}</span>
          <Switch
            checked={form.autoStart}
            onChange={(c) => updateField("autoStart", c)}
          />
        </div>

        <div class="lm-switch-row">
          <span>{en ? "Memory guardrails on start" : "启动时显存保护校准"}</span>
          <Switch
            checked={form.recommend}
            onChange={(c) => updateField("recommend", c)}
          />
        </div>

        {!isDefault ? (
          <div class="lm-rec-row">
            <Button
              size="sm"
              variant="secondary"
              busy={store.isBusy("dep-form:recommend")}
              disabled={!form.modelKey}
              onClick={() => void handleRecommend()}
            >
              {en ? "Recommend for this device" : "按本机硬件自动推荐"}
            </Button>
          </div>
        ) : null}

        {recommendation ? (
          <div class="feedback-banner" data-tone="info">
            <strong>
              {en
                ? `Recommended: ${recommendation.backend.toUpperCase()} · Est. ${formatBytes(recommendation.estimated_bytes, uiLang)}`
                : `推荐：${recommendation.backend.toUpperCase()} · 预计常驻 ${formatBytes(recommendation.estimated_bytes, uiLang)}`}
            </strong>
            {recommendation.warnings.length > 0 ? (
              <div class="hint">
                {recommendation.warnings.map((w) => resolveError(w, uiLang).message).join(" ")}
              </div>
            ) : null}
          </div>
        ) : null}

        {!isDefault ? (
          <Disclosure summary={en ? "Advanced tuning" : "高级调优"}>
            <InstanceAdvancedTuning
              form={form}
              fieldErrors={fieldErrors}
              capabilities={capabilities}
              en={en}
              onUpdate={updateField}
            />
          </Disclosure>
        ) : null}
      </div>
    </Drawer>
  );
}
