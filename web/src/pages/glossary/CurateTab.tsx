import { useMemo, useState } from "preact/hooks";
import {
  Button,
  NumberStepper,
  SegmentedControl,
  Select,
  SettingRow,
  Switch,
  TextInput,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import { api } from "../../api";
import { probeErrorMessage } from "../channels/channel-errors";
import {
  formatCurateBatchModel,
  formatCurateModelValue,
  parseCurateModelValue,
  resolveCurateTestTarget,
  type GlossaryCurateConfigView,
  type GlossaryListResponse,
} from "../../glossary-view";
import { formatOperationKind } from "../../operation-labels";
import type { OperationItem } from "../../types";
import { OperationProgress } from "../../components/OperationProgress";
import { FaultBanner } from "../../ui/fault-banner";
import { Section, Tag } from "../../ui/primitives";
import { SavedHint } from "../../ui/saved-hint";
import { StatusText } from "../../ui/status-text";
import { formatCurateLastResult, formatCurateScheduleLine } from "./glossary-page-view";

export function CurateTab({
  resp,
  curateOp,
  curateCfg,
  saveStatus,
  saveError,
  savedToken,
  uiLang,
  onUpdateConfig,
  onRetrySave,
  onReload,
  onRefreshStatus,
}: {
  resp: GlossaryListResponse | null;
  curateOp?: OperationItem;
  curateCfg: GlossaryCurateConfigView;
  saveStatus: "idle" | "saving" | "saved" | "error";
  saveError: string | null;
  savedToken: number;
  uiLang: UiLang;
  onUpdateConfig: (
    updater: (prev: GlossaryCurateConfigView) => GlossaryCurateConfigView,
    delayMs: number,
  ) => void;
  onRetrySave: () => void;
  onReload: () => Promise<void>;
  onRefreshStatus: () => Promise<void>;
}) {
  const en = uiLang === "en";
  const store = useFeedbackStore();
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const curateRunning = curateOp?.state === "running";
  const nextRunAt = resp?.curate_state?.next_run_at || resp?.curate_schedule?.next_run_at || "";
  const lastSkipReason =
    resp?.curate_state?.last_skip_reason || resp?.curate_schedule?.last_skip_reason || "";
  const lastSkipAt = resp?.curate_state?.last_skip_at || resp?.curate_schedule?.last_skip_at || "";
  const latestBatch = resp?.batches?.[0] || null;
  const latestBatchModel = latestBatch ? formatCurateBatchModel(latestBatch) : "";

  const scheduleLine = useMemo(
    () =>
      formatCurateScheduleLine({
        enabled: curateCfg.enabled,
        frequency: curateCfg.frequency,
        intervalHours: curateCfg.interval_hours,
        nextRunAt,
        en,
      }),
    [curateCfg.enabled, curateCfg.frequency, curateCfg.interval_hours, nextRunAt, en],
  );

  const lastResult = useMemo(
    () =>
      formatCurateLastResult({
        curateOp,
        lastSkipReason,
        lastSkipAt,
        latestBatch,
        en,
      }),
    [curateOp, lastSkipReason, lastSkipAt, latestBatch, en],
  );

  const modelOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [
      { value: "", label: en ? "Auto (default cloud)" : "自动（首个可用云端模型）" },
    ];
    for (const m of resp?.curate_models || []) {
      const suffix = m.is_default ? (en ? " (default)" : "（默认）") : "";
      opts.push({
        value: formatCurateModelValue(m.channel_id, m.model),
        label: `${m.label}${suffix}`,
      });
    }
    const curVal = formatCurateModelValue(curateCfg.channel_id, curateCfg.model);
    if (curVal && !opts.some((o) => o.value === curVal)) {
      opts.push({
        value: curVal,
        label: `${curateCfg.model || curateCfg.channel_id}${en ? " (unavailable)" : "（不可用）"}`,
      });
    }
    return opts;
  }, [resp?.curate_models, curateCfg.channel_id, curateCfg.model, en]);

  const dailyUsageNote = useMemo(() => {
    const note = en ? "Applies to scheduled runs only" : "仅限制后台定时整理，手动点击不受影响";
    if (!resp?.curate_state) return note;
    const now = new Date();
    const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const used = resp.curate_state.daily_day === todayLocal ? resp.curate_state.daily_calls : 0;
    return en ? `Used today: ${used} · ${note}` : `今日已用 ${used} 次 · ${note}`;
  }, [resp?.curate_state, en]);

  const handleRunCurate = () =>
    runTracked({ key: "glossary:run-curate", scope: "glossary-curate", lang: uiLang }, async () => {
      await api("/api/v1/glossary/curate/run", {});
      await onRefreshStatus();
    });

  const handleTestModel = () =>
    runTracked({ key: "glossary:test-curate", scope: "glossary-curate", lang: uiLang }, async () => {
      const { channelId: chId, model } = resolveCurateTestTarget(curateCfg, resp?.curate_models);
      if (!chId) {
        setTestResult({
          ok: false,
          text: en ? "No cloud channel available to test." : "没有可测试的云端渠道。",
        });
        return;
      }
      setTestResult(null);
      const r = await api<{ ok: boolean; latency_ms?: number; error?: string; detail?: string }>(
        "/api/v1/channels/test",
        { id: chId, model },
      );
      if (r.ok) {
        setTestResult({
          ok: true,
          text: en ? `OK · ${r.latency_ms ?? 0} ms` : `测试通过 · ${r.latency_ms ?? 0} ms`,
        });
      } else {
        setTestResult({ ok: false, text: probeErrorMessage(r.error, uiLang, r.detail) });
      }
    });

  const handleUndoBatch = (batchId: string) =>
    runTracked({ key: `glossary:undo:${batchId}`, scope: "glossary-curate", lang: uiLang }, async () => {
      const r = await api<{ reverted: number }>("/api/v1/glossary/batches/undo", { batch_id: batchId });
      await Promise.all([onReload(), onRefreshStatus()]);
      toast(
        en ? `Reverted ${r.reverted} change(s).` : `已撤销本次整理（回滚 ${r.reverted} 条）。`,
        "info",
        { dedupeKey: "glossary:action" },
      );
    });

  return (
    <div class="glp-tab-stack">
      <div class="glp-curate-top">
        <div class="glp-curate-top-info">
          <span class="glp-curate-schedule" title={scheduleLine.title}>
            {scheduleLine.text}
          </span>
          <SavedHint token={savedToken} lang={uiLang} />
        </div>
        <Button
          size="sm"
          variant="primary"
          disabled={curateRunning}
          busy={store.isBusy("glossary:run-curate")}
          onClick={() => void handleRunCurate()}
        >
          {curateRunning ? (en ? "Curating…" : "整理中…") : en ? "Curate now" : "立即整理"}
        </Button>
      </div>

      {saveStatus === "error" && saveError ? (
        <FaultBanner
          reason={saveError}
          tone="fault"
          action={{ label: en ? "Retry" : "重试", onClick: onRetrySave }}
          lang={uiLang}
        />
      ) : null}

      {curateOp && curateRunning ? (
        <OperationProgress
          op={curateOp}
          kindLabel={formatOperationKind("glossary_curate", uiLang)}
          compact
          lang={uiLang}
          busyCancel={store.isBusy(`op:cancel:${curateOp.id}`)}
          onCancel={() =>
            void runTracked(
              { key: `op:cancel:${curateOp.id}`, scope: "glossary-curate", lang: uiLang },
              async () => {
                await api("/api/v1/tasks/cancel", { id: curateOp.id });
                await onRefreshStatus();
              },
            )
          }
        />
      ) : lastResult ? (
        <div class="glp-curate-last">
          <StatusText state={lastResult.state} label={lastResult.text} title={lastResult.title} lang={uiLang} />
          {latestBatchModel ? (
            <Tag tone="muted" title={latestBatchModel}>
              {latestBatchModel}
            </Tag>
          ) : null}
          {latestBatch && latestBatch.status === "done" ? (
            <Button
              size="sm"
              variant="ghost"
              busy={store.isBusy(`glossary:undo:${latestBatch.id}`)}
              onClick={() => void handleUndoBatch(latestBatch.id)}
            >
              {en ? "Undo batch" : "撤销本批"}
            </Button>
          ) : null}
        </div>
      ) : null}

      <Section
        title={en ? "Schedule & rules" : "定时与规则"}
        description={
          en
            ? "Settings save automatically. Calls queue at lowest priority behind translations."
            : "修改即自动保存。调用走所选渠道最低优先级队列，不抢占翻译。"
        }
        flush
      >
        <div class="glp-curate-rows">
          <SettingRow title={en ? "Enable scheduled curation" : "启用定时整理"}>
            <Switch
              checked={curateCfg.enabled}
              onChange={(enabled) => onUpdateConfig((prev) => ({ ...prev, enabled }), 0)}
            />
          </SettingRow>

          <SettingRow
            title={en ? "Curation model" : "整理模型"}
            description={
              testResult ? (
                <StatusText state={testResult.ok ? "ok" : "fault"} label={testResult.text} lang={uiLang} />
              ) : undefined
            }
            controlWidth="wide"
          >
            <div class="glp-model-row">
              <div class="glp-model-select">
                <Select
                  value={formatCurateModelValue(curateCfg.channel_id, curateCfg.model)}
                  options={modelOptions}
                  onValueChange={(val) => {
                    const parsed = parseCurateModelValue(val);
                    setTestResult(null);
                    onUpdateConfig((prev) => ({ ...prev, ...parsed }), 0);
                  }}
                />
              </div>
              <Button
                size="sm"
                variant="secondary"
                busy={store.isBusy("glossary:test-curate")}
                onClick={() => void handleTestModel()}
              >
                {en ? "Test" : "测试"}
              </Button>
            </div>
          </SettingRow>

          <SettingRow title={en ? "Frequency" : "整理频率"} controlWidth="wide">
            <SegmentedControl
              value={curateCfg.frequency}
              ariaLabel={en ? "Curation frequency" : "整理频率"}
              onChange={(frequency) => onUpdateConfig((prev) => ({ ...prev, frequency }), 0)}
              options={[
                { value: "daily", label: en ? "Daily" : "每天" },
                { value: "interval", label: en ? "Every N hours" : "每 N 小时" },
                { value: "manual", label: en ? "Manual only" : "仅手动" },
              ]}
            />
          </SettingRow>

          {curateCfg.frequency === "interval" ? (
            <SettingRow title={en ? "Interval (hours)" : "间隔小时"} controlWidth="narrow">
              <div class="glp-unit-stepper">
                <NumberStepper
                  en={en}
                  name={en ? "Interval hours" : "间隔小时"}
                  unit={en ? "h" : "小时"}
                  min={1}
                  max={168}
                  value={curateCfg.interval_hours}
                  onValueInput={(v) =>
                    onUpdateConfig((prev) => ({ ...prev, interval_hours: Number(v) || 1 }), 500)
                  }
                />
              </div>
            </SettingRow>
          ) : null}

          <SettingRow title={en ? "Schedule window" : "运行时段"} controlWidth="wide">
            <SegmentedControl
              value={curateCfg.schedule_mode}
              ariaLabel={en ? "Schedule window mode" : "运行时段"}
              onChange={(schedule_mode) => onUpdateConfig((prev) => ({ ...prev, schedule_mode }), 0)}
              options={[
                { value: "idle", label: en ? "When idle" : "空闲时" },
                { value: "window", label: en ? "Time window" : "指定时段" },
              ]}
            />
          </SettingRow>

          {curateCfg.schedule_mode === "window" ? (
            <SettingRow title={en ? "Time range (HH:MM)" : "时段范围（HH:MM）"} controlWidth="medium">
              <div class="glp-window-row">
                <TextInput
                  value={curateCfg.window_start}
                  placeholder="02:00"
                  aria-label={en ? "Window start" : "开始时间"}
                  onValueInput={(window_start) =>
                    onUpdateConfig((prev) => ({ ...prev, window_start }), 500)
                  }
                />
                <span class="ui-muted">—</span>
                <TextInput
                  value={curateCfg.window_end}
                  placeholder="06:00"
                  aria-label={en ? "Window end" : "结束时间"}
                  onValueInput={(window_end) =>
                    onUpdateConfig((prev) => ({ ...prev, window_end }), 500)
                  }
                />
              </div>
            </SettingRow>
          ) : null}

          <SettingRow
            title={en ? "Daily API call limit" : "每日调用上限"}
            description={dailyUsageNote}
            controlWidth="narrow"
          >
            <div class="glp-unit-stepper">
              <NumberStepper
                en={en}
                name={en ? "Daily call limit" : "每日调用上限"}
                unit={en ? "calls" : "次"}
                min={0}
                max={500}
                value={curateCfg.daily_call_limit}
                onValueInput={(v) =>
                  onUpdateConfig((prev) => ({ ...prev, daily_call_limit: Number(v) }), 500)
                }
              />
            </div>
          </SettingRow>

          <SettingRow title={en ? "Auto-adopt rule" : "自动生效门槛"} controlWidth="wide">
            <Select
              value={curateCfg.auto_adopt_mode}
              onValueChange={(val) =>
                onUpdateConfig(
                  (prev) => ({
                    ...prev,
                    auto_adopt_mode:
                      val === "all_pending" || val === "high_confidence" ? val : "auto",
                  }),
                  0,
                )
              }
              options={[
                {
                  value: "auto",
                  label: en
                    ? "AI auto-adopt terms, drop noise (Recommended)"
                    : "AI 自动确认采纳，杂词直接忽略（推荐）",
                },
                {
                  value: "high_confidence",
                  label: en
                    ? "Auto-adopt high confidence, review rest"
                    : "把握大的直接生效，其余待确认",
                },
                {
                  value: "all_pending",
                  label: en ? "Send all to pending review" : "全部待确认",
                },
              ]}
            />
          </SettingRow>
        </div>
      </Section>
    </div>
  );
}
