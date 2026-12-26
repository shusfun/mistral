import { CopyField, resolveError, useFeedbackStore, type UiLang } from "@shared/design-system";
import { OperationProgress } from "../../components/OperationProgress";
import { formatOperationKind } from "../../operation-labels";
import type { DeploymentView, OperationItem } from "../../types";
import { FaultBanner } from "../../ui/fault-banner";
import { StatusText } from "../../ui/status-text";

export function InstanceExpandedRow({
  dep,
  prepOp,
  fallbackOp,
  runtimeReady,
  sample,
  logs,
  uiLang,
  onCancelOp,
  onRetryPrepare,
  onFallbackCpu,
}: {
  dep: DeploymentView;
  prepOp?: OperationItem;
  fallbackOp?: OperationItem;
  runtimeReady: boolean;
  sample?: { latencyMs: number; sample: string };
  logs?: string;
  uiLang: UiLang;
  onCancelOp: (op: OperationItem) => void;
  onRetryPrepare: (op: OperationItem) => void;
  onFallbackCpu: (dep: DeploymentView) => void;
}) {
  const store = useFeedbackStore();
  const en = uiLang === "en";
  const logTail = dep.status.last_failure?.log_tail || dep.status.detail || "";

  return (
    <div class="lm-expand-body">
      {prepOp && prepOp.state !== "success" ? (
        <OperationProgress
          op={prepOp}
          kindLabel={formatOperationKind("prepare", uiLang)}
          compact
          hideHeader
          lang={uiLang}
          busyCancel={store.isBusy(`op:cancel:${prepOp.id}`)}
          busyRetry={store.isBusy(`op:retry:${prepOp.id}`)}
          onCancel={prepOp.state === "running" ? () => onCancelOp(prepOp) : undefined}
          onRetry={
            prepOp.prepare &&
            (prepOp.state === "failed" ||
              prepOp.state === "interrupted" ||
              prepOp.state === "cancelled")
              ? () => onRetryPrepare(prepOp)
              : undefined
          }
        />
      ) : null}

      {fallbackOp && fallbackOp.state !== "success" ? (
        <OperationProgress
          op={fallbackOp}
          kindLabel={formatOperationKind("fallback_cpu", uiLang)}
          compact
          hideHeader
          lang={uiLang}
          busyCancel={store.isBusy(`op:cancel:${fallbackOp.id}`)}
          onCancel={fallbackOp.state === "running" ? () => onCancelOp(fallbackOp) : undefined}
        />
      ) : null}

      {dep.status.warning && runtimeReady ? (
        <FaultBanner
          tone="attention"
          reason={resolveError(dep.status.warning, uiLang).message}
        />
      ) : null}

      {dep.status.error ? (
        <FaultBanner
          reason={resolveError(dep.status.error, uiLang).message}
          impact={
            dep.backend !== "cpu"
              ? en
                ? "Switching to CPU avoids GPU/driver issues."
                : "可切换为 CPU 运行以避开显卡或驱动问题。"
              : undefined
          }
          action={
            dep.backend !== "cpu"
              ? {
                  label: en ? "Use CPU" : "改用 CPU",
                  onClick: () => onFallbackCpu(dep),
                }
              : undefined
          }
        />
      ) : null}

      {sample ? (
        <StatusText
          state="ok"
          label={
            en
              ? `Verified (${sample.latencyMs} ms): "${sample.sample}"`
              : `测试通过（${sample.latencyMs} ms）：「${sample.sample}」`
          }
        />
      ) : null}

      {logTail ? <pre class="lm-log-pre">{logTail}</pre> : null}

      <CopyField
        label={en ? "Client model / instance ID" : "客户端调用标识"}
        value={dep.default ? dep.model : dep.id}
        lang={uiLang}
      />

      {logs ? <pre class="lm-log-pre">{logs}</pre> : null}
    </div>
  );
}
