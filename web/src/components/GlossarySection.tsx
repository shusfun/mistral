import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Badge,
  Button,
  Dialog,
  FeedbackBanner,
  IconCheck,
  IconPlus,
  IconTrash,
  NumberStepper,
  SearchInput,
  SegmentedControl,
  Select,
  SettingGroup,
  SettingRow,
  Switch,
  TextInput,
  Textarea,
  confirmAction,
  feedbackStore,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import type { UiLang } from "@shared/design-system/errors";
import { api } from "../api";
import { probeErrorMessage } from "../pages/channels/channel-errors";
import {
  buildGlossaryImportPayload,
  filterGlossaryEntries,
  formatCurateBatchModel,
  formatCurateBatchSummary,
  formatCurateModelValue,
  formatCurateSaveStatus,
  formatCurateSkipReason,
  formatGlossaryExamples,
  formatGlossarySourceLabel,
  isCurateConfigEqual,
  paginateItems,
  parseCurateModelValue,
  resolveCurateTestTarget,
  resolveKeepOriginalToggleOff,
  validateGlossaryCurateConfig,
  type CurateSaveStatus,
  type GlossaryCurateConfigView,
  type GlossaryEntryView,
  type GlossaryListResponse,
  type GlossarySourceFilter,
} from "../glossary-view";
import { formatOperationKind, pickOperation } from "../operation-labels";
import type { OperationItem } from "../types";
import { Menu } from "../ui/overlays";
import { DataTable } from "../ui/data-table";
import { EmptyState, Tag } from "../ui/primitives";
import { OperationProgress } from "./OperationProgress";

const DEFAULT_CURATE_CFG: GlossaryCurateConfigView = {
  enabled: true,
  channel_id: "",
  model: "",
  frequency: "daily",
  interval_hours: 24,
  schedule_mode: "idle",
  window_start: "02:00",
  window_end: "06:00",
  daily_call_limit: 20,
  auto_adopt_mode: "auto",
};

export function GlossarySection({
  targetLang,
  operations,
  uiLang,
  active = true,
  onRefreshStatus,
}: {
  targetLang: string;
  operations: readonly OperationItem[];
  uiLang: UiLang;
  active?: boolean;
  onRefreshStatus: () => Promise<void>;
}) {
  const en = uiLang === "en";
  const store = useFeedbackStore();

  const [resp, setResp] = useState<GlossaryListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [sourceFilter, setSourceFilter] = useState<GlossarySourceFilter>("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const [protectedExpanded, setProtectedExpanded] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editingText, setEditingText] = useState("");
  const [editingDisableKeepId, setEditingDisableKeepId] = useState<number | null>(null);
  const inlineEditWrapRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusEditIdRef = useRef<number | null>(null);

  // Add term dialog
  const [addOpen, setAddOpen] = useState(false);
  const [newEN, setNewEN] = useState("");
  const [newTrans, setNewTrans] = useState("");
  const [newKeep, setNewKeep] = useState(false);

  // Import seed dialog
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");

  // Curate config state & autosave tracking
  const [curateCfg, setCurateCfg] = useState<GlossaryCurateConfigView>(DEFAULT_CURATE_CFG);
  const [curateSaved, setCurateSaved] = useState<GlossaryCurateConfigView>(DEFAULT_CURATE_CFG);
  const [curateSaveStatus, setCurateSaveStatus] = useState<CurateSaveStatus>("idle");
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const mountedRef = useRef(true);
  const curateCfgRef = useRef<GlossaryCurateConfigView>(DEFAULT_CURATE_CFG);
  const curateSavedRef = useRef<GlossaryCurateConfigView>(DEFAULT_CURATE_CFG);
  const savingCurateRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saveSeqRef = useRef(0);
  const prevActiveRef = useRef(active);

  const isCurateDirty = () =>
    saveTimerRef.current !== undefined ||
    !isCurateConfigEqual(curateCfgRef.current, curateSavedRef.current);

  const saveCurateNow = async (nextCfg: GlossaryCurateConfigView) => {
    if (saveTimerRef.current !== undefined) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
    }
    const errField = validateGlossaryCurateConfig(nextCfg);
    if (errField) {
      if (mountedRef.current) {
        setCurateSaveStatus("error");
        feedbackStore.setBanner("glossary-curate", {
          tone: "error",
          message: en
            ? "Invalid curation schedule or daily limit (0–500)."
            : "整理设置无效：请检查时间窗（HH:MM）、间隔小时（1–168）和每日上限（0–500）。",
        });
      }
      return;
    }
    const seq = ++saveSeqRef.current;
    savingCurateRef.current = true;
    if (mountedRef.current) {
      setCurateSaveStatus("saving");
      feedbackStore.clearBanner("glossary-curate");
    }
    try {
      await api("/api/v1/glossary/curate/config", nextCfg);
      if (seq === saveSeqRef.current) {
        curateSavedRef.current = nextCfg;
        if (mountedRef.current) {
          setCurateSaved(nextCfg);
          setCurateSaveStatus("saved");
        }
      }
    } catch (err) {
      if (seq === saveSeqRef.current && mountedRef.current) {
        setCurateSaveStatus("error");
        feedbackStore.reportError("glossary-curate", err, uiLang);
      }
    } finally {
      if (seq === saveSeqRef.current) {
        savingCurateRef.current = false;
      }
    }
  };

  const updateCurateConfig = (
    updater: (prev: GlossaryCurateConfigView) => GlossaryCurateConfigView,
    delayMs: number,
  ) => {
    const next = updater(curateCfgRef.current);
    curateCfgRef.current = next;
    setCurateCfg(next);
    if (saveTimerRef.current !== undefined) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
    }
    if (delayMs <= 0) {
      void saveCurateNow(next);
      return;
    }
    setCurateSaveStatus("idle");
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = undefined;
      void saveCurateNow(curateCfgRef.current);
    }, delayMs);
  };

  const flushCurateSave = () => {
    if (saveTimerRef.current !== undefined) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
      if (!isCurateConfigEqual(curateCfgRef.current, curateSavedRef.current)) {
        void saveCurateNow(curateCfgRef.current);
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      flushCurateSave();
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevActiveRef.current && !active) {
      flushCurateSave();
    }
    prevActiveRef.current = active;
  }, [active]);

  useEffect(() => {
    if (editingId !== null && pendingFocusEditIdRef.current === editingId) {
      pendingFocusEditIdRef.current = null;
      const input = inlineEditWrapRef.current?.querySelector<HTMLInputElement>("input");
      input?.focus();
    }
  }, [editingId]);

  const loadGlossary = async (options?: { silent?: boolean }) => {
    try {
      const qs = new URLSearchParams({ target_lang: targetLang || "zh-CN" });
      const data = await api<GlossaryListResponse>(
        `/api/v1/glossary?${qs.toString()}`,
        undefined,
        { silent: options?.silent },
      );
      setResp(data);
      // 正在编辑或有待保存改动/保存请求飞行中时，绝不覆盖本地表单。
      if (!isCurateDirty() && !savingCurateRef.current) {
        const cfg = { ...DEFAULT_CURATE_CFG, ...(data.curate_config || {}) };
        curateCfgRef.current = cfg;
        curateSavedRef.current = cfg;
        setCurateCfg(cfg);
        setCurateSaved(cfg);
      }
    } catch (err) {
      feedbackStore.reportError("glossary", err, uiLang);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadGlossary({ silent: true });
  }, [targetLang]);

  const curateOp = pickOperation(operations, { kind: "glossary_curate" });
  const curateRunning = curateOp?.state === "running";
  const prevCurateRunningRef = useRef(false);

  useEffect(() => {
    const wasRunning = prevCurateRunningRef.current;
    prevCurateRunningRef.current = curateRunning;
    if (
      (wasRunning && !curateRunning) ||
      (curateOp && (curateOp.state === "success" || curateOp.state === "failed"))
    ) {
      void loadGlossary({ silent: true });
    }
  }, [curateOp?.id, curateOp?.state, curateRunning]);

  const filteredEntries = useMemo(
    () => filterGlossaryEntries(resp?.entries || [], { source: sourceFilter, query }),
    [resp?.entries, sourceFilter, query],
  );

  useEffect(() => {
    setPage(1);
  }, [sourceFilter, query]);

  const paginated = useMemo(
    () => paginateItems(filteredEntries, page, pageSize),
    [filteredEntries, page, pageSize],
  );

  const pendingCount = resp?.counts?.pending ?? 0;
  const keepCount = resp?.counts?.keep_original ?? 0;
  const autoActiveCount = useMemo(
    () => (resp?.entries || []).filter((e) => e.source === "auto" && e.status === "active").length,
    [resp?.entries],
  );
  const curateDirty = !isCurateConfigEqual(curateCfg, curateSaved);
  const saveStatusText = formatCurateSaveStatus(curateSaveStatus, en);

  const modelOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [
      {
        value: "",
        label: en ? "Auto (default cloud)" : "自动（首个可用云端模型）",
      },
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

  const handleAddEntry = () =>
    runTracked({ key: "glossary:add", scope: "glossary", lang: uiLang }, async () => {
      if (!newEN.trim() || (!newKeep && !newTrans.trim())) {
        feedbackStore.setBanner("glossary", {
          tone: "error",
          message: en ? "Term and translation are required." : "请填写英文术语和译名（或勾选保留原文）。",
        });
        return;
      }
      await api("/api/v1/glossary/save", {
        en: newEN.trim(),
        target_lang: targetLang || "zh-CN",
        translation: newKeep ? "" : newTrans.trim(),
        keep_original: newKeep,
        source: "manual",
        status: "active",
      });
      setNewEN("");
      setNewTrans("");
      setNewKeep(false);
      setAddOpen(false);
      await loadGlossary();
      toast(en ? "Term added." : "已添加术语。", "success", { dedupeKey: "glossary:action" });
    });

  const handleSaveInline = (entry: GlossaryEntryView) =>
    runTracked({ key: `glossary:save:${entry.id}`, scope: "glossary", lang: uiLang }, async () => {
      const nextKeep = editingDisableKeepId === entry.id ? false : entry.keep_original;
      const nextTrans = editingText.trim();
      if (!nextKeep && !nextTrans) return;
      await api("/api/v1/glossary/save", {
        id: entry.id,
        en: entry.en,
        target_lang: entry.target_lang,
        translation: nextKeep ? "" : nextTrans,
        keep_original: nextKeep,
        source: "manual",
        status: entry.status === "pending" ? "active" : entry.status,
      });
      setEditingId(null);
      setEditingText("");
      setEditingDisableKeepId(null);
      await loadGlossary();
      toast(en ? "Term updated." : "术语已更新。", "success", { dedupeKey: "glossary:action" });
    });

  const handleToggleKeep = (entry: GlossaryEntryView, keep: boolean) => {
    if (!keep) {
      const decision = resolveKeepOriginalToggleOff(entry);
      if (decision.enterInlineEdit) {
        pendingFocusEditIdRef.current = entry.id;
        setEditingDisableKeepId(entry.id);
        setEditingId(entry.id);
        setEditingText("");
        return;
      }
    }
    return runTracked({ key: `glossary:keep:${entry.id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/save", {
        id: entry.id,
        en: entry.en,
        target_lang: entry.target_lang,
        translation: keep ? "" : entry.translation,
        keep_original: keep,
        source: "manual",
        status: entry.status,
      });
      await loadGlossary();
    });
  };

  const handleDelete = async (entry: GlossaryEntryView) => {
    const ok = await confirmAction({
      message: en ? `Delete glossary term "${entry.en}"?` : `删除术语「${entry.en}」？`,
      danger: true,
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked({ key: `glossary:del:${entry.id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/delete", { id: entry.id });
      await loadGlossary();
      toast(en ? "Term deleted." : "已删除术语。", "info", { dedupeKey: "glossary:action" });
    });
  };

  const handleAdopt = (id: number) =>
    runTracked({ key: `glossary:adopt:${id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/adopt", { id });
      await loadGlossary();
    });

  const handleAdoptAll = () =>
    runTracked({ key: "glossary:adopt-all", scope: "glossary", lang: uiLang }, async () => {
      const r = await api<{ adopted: number }>("/api/v1/glossary/adopt", {
        all: true,
        target_lang: targetLang || "zh-CN",
      });
      await loadGlossary();
      toast(
        en ? `Adopted ${r.adopted} pending term(s).` : `已采纳全部 ${r.adopted} 条待确认术语。`,
        "success",
        { dedupeKey: "glossary:action" },
      );
    });

  const handleReject = (id: number) =>
    runTracked({ key: `glossary:reject:${id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/reject", { id });
      await loadGlossary();
    });

  const handleRejectAll = async () => {
    if (pendingCount <= 0) return;
    const ok = await confirmAction({
      danger: true,
      title: en ? "Reject all pending terms?" : "驳回全部待确认术语？",
      message: en
        ? `This will reject all ${pendingCount} pending term(s). You can undo this batch from Last curation batch below.`
        : `将驳回全部 ${pendingCount} 条待确认术语（可在下方最近整理记录中撤销本批）。`,
      confirmLabel: en ? "Reject all" : "驳回全部",
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked({ key: "glossary:reject-all", scope: "glossary", lang: uiLang }, async () => {
      const r = await api<{ ok?: boolean; rejected: number; batch_id?: string }>(
        "/api/v1/glossary/reject",
        {
          all: true,
          target_lang: targetLang || "zh-CN",
        },
      );
      await loadGlossary();
      toast(
        en
          ? `Rejected ${r.rejected} pending term(s).`
          : `已驳回全部 ${r.rejected} 条待确认术语。`,
        "info",
        { dedupeKey: "glossary:action" },
      );
    });
  };

  const handleImportSeed = () =>
    runTracked({ key: "glossary:import", scope: "glossary", lang: uiLang }, async () => {
      const text = importText.trim();
      if (!text) return;
      const payload = buildGlossaryImportPayload(text, targetLang || "zh-CN");
      const res = await api<{
        added: number;
        skipped_manual: number;
        skipped_limit: number;
        skipped_invalid: number;
      }>("/api/v1/glossary/import", payload);
      setImportText("");
      setImportOpen(false);
      await loadGlossary();
      toast(
        en
          ? `Imported ${res.added} seed term(s) for review.`
          : `已导入 ${res.added} 条种子词条待确认${res.skipped_manual ? `（跳过手动 ${res.skipped_manual} 条）` : ""}。`,
        "success",
        { dedupeKey: "glossary:action" },
      );
    });

  const handleRetrySaveCurate = () => {
    void saveCurateNow(curateCfgRef.current);
  };

  const handleReviewPending = () =>
    runTracked({ key: "glossary:review-pending", scope: "glossary", lang: uiLang }, async () => {
      feedbackStore.clearBanner("glossary");
      await api("/api/v1/glossary/curate/run", { mode: "review_pending" });
      await onRefreshStatus();
    });

  const handleAuditActive = async () => {
    if (autoActiveCount <= 0 || curateRunning) return;
    const ok = await confirmAction({
      title: en ? "AI clean active auto terms?" : "AI 清洗已生效术语？",
      message: en
        ? "Only AI-generated active terms will be reviewed. Manual terms will not be changed, and you can undo this batch afterwards."
        : "仅审核 AI 自动生成的已生效术语，不会改动手动添加的词条，且支持一键撤销本批。",
      confirmLabel: en ? "Start cleanup" : "开始清洗",
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked({ key: "glossary:audit-active", scope: "glossary", lang: uiLang }, async () => {
      feedbackStore.clearBanner("glossary");
      await api("/api/v1/glossary/curate/run", { mode: "audit_active" });
      await onRefreshStatus();
      toast(
        en ? "AI cleanup of active auto terms started." : "已开始 AI 清洗已生效术语。",
        "info",
        { dedupeKey: "glossary:action" },
      );
    });
  };

  const handleRunCurate = () =>
    runTracked({ key: "glossary:run-curate", scope: "glossary-curate", lang: uiLang }, async () => {
      feedbackStore.clearBanner("glossary-curate");
      await api("/api/v1/glossary/curate/run", {});
      await onRefreshStatus();
    });

  const handleTestCurateModel = () =>
    runTracked({ key: "glossary:test-curate", scope: "glossary-curate", lang: uiLang }, async () => {
      const { channelId: chId, model } = resolveCurateTestTarget(curateCfg, resp?.curate_models);
      if (!chId) {
        const msg = en ? "No cloud channel available to test." : "没有可测试的云端渠道。";
        setTestResult({ ok: false, text: msg });
        toast(msg, "error", { dedupeKey: "glossary:test-curate" });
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
        const errText = probeErrorMessage(r.error, uiLang, r.detail);
        setTestResult({
          ok: false,
          text: errText,
        });
        toast(errText, "error", { dedupeKey: "glossary:test-curate" });
      }
    });

  const handleUndoBatch = (batchId: string) =>
    runTracked({ key: `glossary:undo:${batchId}`, scope: "glossary-curate", lang: uiLang }, async () => {
      const r = await api<{ reverted: number }>("/api/v1/glossary/batches/undo", { batch_id: batchId });
      await loadGlossary();
      toast(
        en ? `Reverted ${r.reverted} change(s).` : `已撤销本次整理（回滚 ${r.reverted} 条）。`,
        "info",
        { dedupeKey: "glossary:action" },
      );
    });

  const handleCancelCurateOp = (op: OperationItem) =>
    runTracked({ key: `op:cancel:${op.id}`, scope: "glossary-curate", lang: uiLang }, async () => {
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefreshStatus();
    });

  const latestBatch = resp?.batches?.[0] || null;
  const latestBatchSummary = latestBatch ? formatCurateBatchSummary(latestBatch, en) : null;
  const latestBatchModel = latestBatch ? formatCurateBatchModel(latestBatch) : "";
  const counts = resp?.counts;
  const nextRunAt = resp?.curate_state?.next_run_at || resp?.curate_schedule?.next_run_at || "";
  const lastSkipReason =
    resp?.curate_state?.last_skip_reason || resp?.curate_schedule?.last_skip_reason || "";
  const lastSkipAt = resp?.curate_state?.last_skip_at || resp?.curate_schedule?.last_skip_at || "";
  const formatScheduleTime = (iso: string) => {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return iso;
    return new Date(ts).toLocaleString(en ? "en-US" : "zh-CN");
  };

  return (
    <>
      <FeedbackBanner scope="glossary" lang={uiLang} />
      <div class="gl-glossary-group">
      <SettingGroup
        title={en ? "Glossary" : "术语表"}
        description={
          en
            ? `Fixed terms matched whole-word with English inflections. ${counts?.total ?? 0} / ${resp?.limit ?? 2000} entries.`
            : `整词匹配（含英文复数与 -ing/-ed 变形），仅注入本段命中的词条。当前 ${counts?.total ?? 0} / ${resp?.limit ?? 2000} 条。`
        }
        actions={
          <div class="gl-header-actions">
            {pendingCount > 0 ? (
              <>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={curateRunning}
                  busy={store.isBusy("glossary:review-pending")}
                  onClick={() => void handleReviewPending()}
                >
                  {en ? `AI review (${pendingCount})` : `AI 审核待确认（${pendingCount}）`}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<IconPlus size={14} />}
                  onClick={() => setAddOpen(true)}
                >
                  {en ? "Add term" : "新增术语"}
                </Button>
                <Menu
                  label={en ? "More glossary actions" : "更多术语操作"}
                  items={[
                    {
                      key: "adopt-all",
                      label: en ? `Adopt all (${pendingCount})` : `采纳全部（${pendingCount}）`,
                      icon: <IconCheck size={14} />,
                      disabled: store.isBusy("glossary:adopt-all"),
                      onSelect: () => void handleAdoptAll(),
                    },
                    {
                      key: "import-seed",
                      label: en ? "Import seed" : "导入种子",
                      onSelect: () => setImportOpen(true),
                    },
                    {
                      key: "audit-active",
                      label: en
                        ? `AI clean active (${autoActiveCount})`
                        : `AI 清洗已生效术语（${autoActiveCount}）`,
                      disabled: autoActiveCount <= 0 || curateRunning || store.isBusy("glossary:audit-active"),
                      onSelect: () => void handleAuditActive(),
                    },
                    {
                      key: "reject-all",
                      label: en ? "Reject all pending" : "驳回全部",
                      danger: true,
                      disabled: store.isBusy("glossary:reject-all"),
                      onSelect: () => void handleRejectAll(),
                    },
                  ]}
                />
              </>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setImportOpen(true)}
                >
                  {en ? "Import seed" : "导入种子"}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  icon={<IconPlus size={14} />}
                  onClick={() => setAddOpen(true)}
                >
                  {en ? "Add term" : "新增术语"}
                </Button>
                <Menu
                  label={en ? "More glossary actions" : "更多术语操作"}
                  items={[
                    {
                      key: "audit-active",
                      label: en
                        ? `AI clean active (${autoActiveCount})`
                        : `AI 清洗已生效术语（${autoActiveCount}）`,
                      disabled: autoActiveCount <= 0 || curateRunning || store.isBusy("glossary:audit-active"),
                      onSelect: () => void handleAuditActive(),
                    },
                  ]}
                />
              </>
            )}
          </div>
        }
        padded
      >
        <div class="gl-filter-bar">
          <SegmentedControl
            value={sourceFilter}
            ariaLabel={en ? "Filter glossary by source" : "按来源筛选术语"}
            onChange={setSourceFilter}
            options={[
              { value: "all", label: en ? "All" : "全部" },
              { value: "manual", label: en ? "Manual" : "手动" },
              { value: "auto", label: en ? "Auto" : "自动" },
              { value: "seed", label: en ? "Seed" : "种子" },
              { value: "keep_original", label: en ? `Keep original (${keepCount})` : `保留原文 (${keepCount})` },
              { value: "pending", label: en ? `Pending (${pendingCount})` : `待确认 (${pendingCount})` },
            ]}
          />
          <div class="gl-search-box">
            <SearchInput
              value={query}
              placeholder={en ? "Search term or translation" : "搜索英文或译名"}
              en={en}
              onValueInput={setQuery}
            />
          </div>
        </div>

        {curateOp && curateRunning ? (
          <div style={{ marginBottom: "12px" }}>
            <OperationProgress
              op={curateOp}
              kindLabel={formatOperationKind("glossary_curate", uiLang)}
              compact
              lang={uiLang}
              busyCancel={store.isBusy(`op:cancel:${curateOp.id}`)}
              onCancel={() => void handleCancelCurateOp(curateOp)}
            />
          </div>
        ) : null}

        {(resp?.protected_terms?.length ?? 0) > 0 ? (
          <div class="gl-protected-terms">
            <span class="hint">{en ? "Kept as-is (deduped):" : "原样保留术语（已去重）："}</span>
            {(protectedExpanded ? resp!.protected_terms : resp!.protected_terms.slice(0, 12)).map((term) => (
              <Tag key={term}>{term}</Tag>
            ))}
            {resp!.protected_terms.length > 12 ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setProtectedExpanded((prev) => !prev)}
              >
                {protectedExpanded
                  ? en
                    ? "Collapse"
                    : "收起"
                  : en
                    ? `Show ${resp!.protected_terms.length - 12} more`
                    : `展开其余 ${resp!.protected_terms.length - 12} 个`}
              </Button>
            ) : null}
          </div>
        ) : null}

        {loading ? (
          <p class="hint" style={{ margin: 0 }}>{en ? "Loading glossary…" : "正在加载术语表…"}</p>
        ) : filteredEntries.length === 0 ? (
          <EmptyState compact title={en ? "No matching terms" : "没有匹配的术语"}>
            {en
              ? "Add terms manually, import a seed file, or run curation."
              : "可以手动新增术语、导入种子词条，或运行术语整理。"}
          </EmptyState>
        ) : (
          <>
            <DataTable
              label={en ? "Glossary entries" : "术语表"}
              rows={paginated.items}
              rowKey={(e) => String(e.id)}
              fixedLayout
              maxHeight="440px"
              wrapClassName="gl-table-wrap"
              columns={[
                {
                  key: "en",
                  header: en ? "Term" : "英文术语",
                  render: (e) => {
                    const exampleText = e.status === "pending" ? formatGlossaryExamples(e.examples) : "";
                    return (
                      <div class="gl-term-cell">
                        <div class="gl-term-head">
                          <strong class="gl-term-name ui-truncate" title={e.en}>{e.en}</strong>
                          <Badge tone={e.status === "pending" ? "warning" : e.source === "manual" ? "info" : "neutral"}>
                            {e.status === "pending"
                              ? en
                                ? "Pending"
                                : "待确认"
                              : formatGlossarySourceLabel(e.source, en)}
                          </Badge>
                          {e.status === "pending" ? (
                            <span class="hint">{Math.round((e.confidence || 0) * 100)}%</span>
                          ) : null}
                        </div>
                        {exampleText ? (
                          <div class="hint gl-example" title={exampleText}>
                            {exampleText}
                          </div>
                        ) : null}
                      </div>
                    );
                  },
                },
                {
                  key: "translation",
                  header: en ? "Translation" : "固定译名",
                  width: "184px",
                  render: (e) => {
                    const isEditingThis = editingId === e.id;
                    const disablingKeep = editingDisableKeepId === e.id;
                    if (e.keep_original && !(isEditingThis && disablingKeep)) {
                      return <Tag>{en ? "Keep original" : "保留原文"}</Tag>;
                    }
                    if (isEditingThis) {
                      return (
                        <div ref={inlineEditWrapRef} class="gl-inline-edit">
                          <TextInput
                            value={editingText}
                            placeholder={
                              disablingKeep
                                ? en
                                  ? "Enter translation to save"
                                  : "输入中文译名后保存"
                                : undefined
                            }
                            onValueInput={setEditingText}
                            aria-label={en ? `Edit ${e.en}` : `编辑 ${e.en}`}
                          />
                          <div class="gl-inline-edit-actions">
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={!editingText.trim()}
                              busy={store.isBusy(`glossary:save:${e.id}`)}
                              onClick={() => void handleSaveInline(e)}
                            >
                              {en ? "Save" : "保存"}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setEditingId(null);
                                setEditingText("");
                                setEditingDisableKeepId(null);
                              }}
                            >
                              {en ? "Cancel" : "取消"}
                            </Button>
                          </div>
                        </div>
                      );
                    }
                    return (
                      <Button
                        size="sm"
                        variant="ghost"
                        class="gl-translation-btn"
                        title={e.translation || undefined}
                        onClick={() => {
                          setEditingDisableKeepId(null);
                          setEditingId(e.id);
                          setEditingText(e.translation);
                        }}
                      >
                        <span class="ui-truncate" title={e.translation || undefined}>
                          {e.translation || "—"}
                        </span>
                      </Button>
                    );
                  },
                },
                {
                  key: "keep",
                  header: en ? "Keep" : "保留原文",
                  align: "center",
                  width: "80px",
                  render: (e) => (
                    <Switch
                      checked={e.keep_original}
                      onChange={(next) => void handleToggleKeep(e, next)}
                    />
                  ),
                },
                {
                  key: "actions",
                  header: en ? "Actions" : "操作",
                  align: "end",
                  width: "168px",
                  render: (e) => (
                    <div class="gl-actions-cell">
                      {e.status === "pending" ? (
                        <>
                          <Button
                            size="sm"
                            variant="secondary"
                            busy={store.isBusy(`glossary:adopt:${e.id}`)}
                            onClick={() => void handleAdopt(e.id)}
                          >
                            {en ? "Adopt" : "采纳"}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            busy={store.isBusy(`glossary:reject:${e.id}`)}
                            onClick={() => void handleReject(e.id)}
                          >
                            {en ? "Reject" : "驳回"}
                          </Button>
                        </>
                      ) : null}
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={en ? `Delete ${e.en}` : `删除 ${e.en}`}
                        icon={<IconTrash size={14} />}
                        busy={store.isBusy(`glossary:del:${e.id}`)}
                        onClick={() => void handleDelete(e)}
                      />
                    </div>
                  ),
                },
              ]}
            />
            <div class="gl-pagination">
              <span class="hint">
                {en
                  ? `Showing ${paginated.startIndex}–${paginated.endIndex} of ${paginated.total}`
                  : `显示第 ${paginated.startIndex}–${paginated.endIndex} 条，共 ${paginated.total} 条`}
              </span>
              {paginated.total > 25 || pageSize > 25 ? (
                <div class="gl-pagination-controls">
                  <Select
                    aria-label={en ? "Rows per page" : "每页条数"}
                    value={String(pageSize)}
                    options={[
                      { value: "25", label: en ? "25 / page" : "25 条/页" },
                      { value: "50", label: en ? "50 / page" : "50 条/页" },
                      { value: "100", label: en ? "100 / page" : "100 条/页" },
                    ]}
                    onValueChange={(val) => {
                      const n = Number(val);
                      setPageSize(n === 50 || n === 100 ? n : 25);
                      setPage(1);
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={paginated.page <= 1}
                    onClick={() => setPage(Math.max(1, paginated.page - 1))}
                  >
                    {en ? "Previous" : "上一页"}
                  </Button>
                  <span class="ui-num gl-pagination-page">
                    {paginated.page} / {paginated.totalPages}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={paginated.page >= paginated.totalPages}
                    onClick={() => setPage(Math.min(paginated.totalPages, paginated.page + 1))}
                  >
                    {en ? "Next" : "下一页"}
                  </Button>
                </div>
              ) : null}
            </div>
          </>
        )}
      </SettingGroup>
      </div>

      <FeedbackBanner scope="glossary-curate" lang={uiLang} />
      <SettingGroup
        title={en ? "Glossary curation" : "术语整理"}
        description={
          en
            ? "Runs only when new cache entries exist. Calls queue at lowest priority behind translations."
            : "仅在有新缓存时运行，调用走所选渠道最低优先级队列，不抢占翻译。"
        }
        actions={
          <>
            {saveStatusText ? (
              <span
                class="ui-field-note"
                data-tone={curateSaveStatus === "error" ? "error" : undefined}
                role="status"
                style={{ fontSize: "12px", alignSelf: "center" }}
              >
                {saveStatusText}
              </span>
            ) : curateDirty ? (
              <span class="ui-muted" style={{ fontSize: "12px", alignSelf: "center" }}>
                {en ? "Pending save…" : "待保存…"}
              </span>
            ) : null}
            {curateSaveStatus === "error" ? (
              <Button size="sm" variant="ghost" onClick={handleRetrySaveCurate}>
                {en ? "Retry" : "重试"}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              disabled={curateRunning}
              busy={store.isBusy("glossary:run-curate")}
              onClick={() => void handleRunCurate()}
            >
              {curateRunning ? (en ? "Curating…" : "整理中…") : en ? "Curate now" : "立即整理"}
            </Button>
          </>
        }
      >
        <SettingRow title={en ? "Enable scheduled curation" : "启用定时整理"}>
          <Switch
            checked={curateCfg.enabled}
            onChange={(enabled) => updateCurateConfig((prev) => ({ ...prev, enabled }), 0)}
          />
        </SettingRow>
        {(nextRunAt && curateCfg.enabled && curateCfg.frequency !== "manual") || lastSkipReason ? (
          <SettingRow
            title={en ? "Schedule status" : "调度状态"}
            description={[
              nextRunAt && curateCfg.enabled && curateCfg.frequency !== "manual"
                ? en
                  ? `Next planned run: ${formatScheduleTime(nextRunAt)}`
                  : `下次计划整理：${formatScheduleTime(nextRunAt)}`
                : "",
              lastSkipReason
                ? en
                  ? `Last skipped: ${formatCurateSkipReason(lastSkipReason, true)}${lastSkipAt ? ` (${formatScheduleTime(lastSkipAt)})` : ""}`
                  : `上次跳过：${formatCurateSkipReason(lastSkipReason, false)}${lastSkipAt ? `（${formatScheduleTime(lastSkipAt)}）` : ""}`
                : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          >
            {null}
          </SettingRow>
        ) : null}
        <SettingRow
          title={en ? "Curation model" : "整理模型"}
          description={
            testResult ? (
              <span style={!testResult.ok ? { color: "var(--color-danger)" } : undefined}>
                {testResult.text}
              </span>
            ) : undefined
          }
          controlWidth="wide"
        >
          <div style={{ display: "flex", gap: "8px", alignItems: "center", width: "100%", flexWrap: "nowrap" }}>
            <div style={{ flex: 1, minWidth: "230px" }}>
              <Select
                value={formatCurateModelValue(curateCfg.channel_id, curateCfg.model)}
                options={modelOptions}
                onValueChange={(val) => {
                  const parsed = parseCurateModelValue(val);
                  setTestResult(null);
                  updateCurateConfig((prev) => ({ ...prev, ...parsed }), 0);
                }}
              />
            </div>
            <Button
              size="sm"
              variant="secondary"
              busy={store.isBusy("glossary:test-curate")}
              onClick={() => void handleTestCurateModel()}
            >
              {en ? "Test" : "测试"}
            </Button>
          </div>
        </SettingRow>
        <SettingRow title={en ? "Frequency" : "整理频率"} controlWidth="wide">
          <SegmentedControl
            value={curateCfg.frequency}
            ariaLabel={en ? "Curation frequency" : "整理频率"}
            onChange={(frequency) => updateCurateConfig((prev) => ({ ...prev, frequency }), 0)}
            options={[
              { value: "daily", label: en ? "Daily" : "每天" },
              { value: "interval", label: en ? "Every N hours" : "每 N 小时" },
              { value: "manual", label: en ? "Manual only" : "仅手动" },
            ]}
          />
        </SettingRow>
        {curateCfg.frequency === "interval" ? (
          <SettingRow title={en ? "Interval (hours)" : "间隔小时"} controlWidth="narrow">
            <NumberStepper
              en={en}
              name={en ? "Interval hours" : "间隔小时"}
              unit={en ? "h" : "小时"}
              min={1}
              max={168}
              value={curateCfg.interval_hours}
              onValueInput={(v) =>
                updateCurateConfig((prev) => ({ ...prev, interval_hours: Number(v) || 1 }), 500)
              }
            />
          </SettingRow>
        ) : null}
        <SettingRow title={en ? "Schedule window" : "运行时段"} controlWidth="wide">
          <SegmentedControl
            value={curateCfg.schedule_mode}
            ariaLabel={en ? "Schedule window mode" : "运行时段"}
            onChange={(schedule_mode) => updateCurateConfig((prev) => ({ ...prev, schedule_mode }), 0)}
            options={[
              { value: "idle", label: en ? "When idle" : "空闲时" },
              { value: "window", label: en ? "Time window" : "指定时段" },
            ]}
          />
        </SettingRow>
        {curateCfg.schedule_mode === "window" ? (
          <SettingRow title={en ? "Time range (HH:MM)" : "时段范围（HH:MM）"} controlWidth="medium">
            <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
              <TextInput
                value={curateCfg.window_start}
                placeholder="02:00"
                aria-label={en ? "Window start" : "开始时间"}
                onValueInput={(window_start) =>
                  updateCurateConfig((prev) => ({ ...prev, window_start }), 500)
                }
              />
              <span>–</span>
              <TextInput
                value={curateCfg.window_end}
                placeholder="06:00"
                aria-label={en ? "Window end" : "结束时间"}
                onValueInput={(window_end) =>
                  updateCurateConfig((prev) => ({ ...prev, window_end }), 500)
                }
              />
            </div>
          </SettingRow>
        ) : null}
        <SettingRow
          title={en ? "Daily API call limit" : "每日调用上限"}
          description={(() => {
            const note = en
              ? "Applies to scheduled runs only"
              : "仅限制后台定时整理，手动点击不受影响";
            if (!resp?.curate_state) return note;
            const now = new Date();
            const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
            const used = resp.curate_state.daily_day === todayLocal ? resp.curate_state.daily_calls : 0;
            return en ? `Used today: ${used} · ${note}` : `今日已用 ${used} 次 · ${note}`;
          })()}
          controlWidth="narrow"
        >
          <NumberStepper
            en={en}
            name={en ? "Daily call limit" : "每日调用上限"}
            unit={en ? "calls" : "次"}
            min={0}
            max={500}
            value={curateCfg.daily_call_limit}
            onValueInput={(v) =>
              updateCurateConfig((prev) => ({ ...prev, daily_call_limit: Number(v) }), 500)
            }
          />
        </SettingRow>
        <SettingRow title={en ? "Auto-adopt rule" : "自动生效门槛"} controlWidth="wide">
          <Select
            value={curateCfg.auto_adopt_mode}
            onValueChange={(val) =>
              updateCurateConfig(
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
        {curateOp ? (
          <div class="mg-setting-row-progress">
            <OperationProgress
              op={curateOp}
              kindLabel={formatOperationKind("glossary_curate", uiLang)}
              compact
              lang={uiLang}
              busyCancel={store.isBusy(`op:cancel:${curateOp.id}`)}
              onCancel={curateOp.state === "running" ? () => void handleCancelCurateOp(curateOp) : undefined}
              successDetail={curateOp.detail || undefined}
            />
          </div>
        ) : null}
        {latestBatch && latestBatchSummary ? (
          <SettingRow
            title={en ? "Last curation batch" : "最近整理记录"}
            description={
              <span class="gl-batch-summary">
                <span style={latestBatchSummary.tone === "error" ? { color: "var(--color-danger)" } : undefined}>
                  {latestBatchSummary.text}
                </span>
                {latestBatchModel ? (
                  <Tag tone="muted" title={latestBatchModel}>
                    {latestBatchModel}
                  </Tag>
                ) : null}
              </span>
            }
          >
            {latestBatch.status === "done" ? (
              <Button
                size="sm"
                variant="ghost"
                busy={store.isBusy(`glossary:undo:${latestBatch.id}`)}
                onClick={() => void handleUndoBatch(latestBatch.id)}
              >
                {en ? "Undo batch" : "撤销本批"}
              </Button>
            ) : null}
          </SettingRow>
        ) : null}
      </SettingGroup>

      <Dialog
        open={addOpen}
        title={en ? "Add glossary term" : "新增术语"}
        dirty={Boolean(newEN.trim() || newTrans.trim())}
        lang={uiLang}
        onClose={() => {
          setNewEN("");
          setNewTrans("");
          setNewKeep(false);
          setAddOpen(false);
        }}
      >
        {(requestCancel) => (
          <>
            <div style={{ display: "grid", gap: "12px" }}>
              <SettingRow title={en ? "English term" : "英文术语"} vertical>
                <TextInput value={newEN} placeholder="contract" onValueInput={setNewEN} />
              </SettingRow>
              <SettingRow title={en ? "Keep original" : "保留原文"}>
                <Switch checked={newKeep} onChange={setNewKeep} />
              </SettingRow>
              {!newKeep ? (
                <SettingRow title={en ? "Translation" : "固定译名"} vertical>
                  <TextInput value={newTrans} placeholder="契约" onValueInput={setNewTrans} />
                </SettingRow>
              ) : null}
            </div>
            <div class="actions" style={{ justifyContent: "flex-end", marginTop: "16px" }}>
              <Button size="sm" variant="ghost" onClick={requestCancel}>
                {en ? "Cancel" : "取消"}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                busy={store.isBusy("glossary:add")}
                onClick={() => void handleAddEntry()}
              >
                {en ? "Save" : "保存"}
              </Button>
            </div>
          </>
        )}
      </Dialog>

      <Dialog
        open={importOpen}
        title={en ? "Import seed terms" : "导入种子词条"}
        dirty={Boolean(importText.trim())}
        lang={uiLang}
        onClose={() => {
          setImportText("");
          setImportOpen(false);
        }}
      >
        {(requestCancel) => (
          <>
            <SettingRow
              title={en ? "JSON or en=translation lines" : "JSON 或「en=中文」文本"}
              description={
                en
                  ? "Imported as pending seed terms; manual entries are never overwritten."
                  : "导入为待确认种子词条；已有手动词条不会被覆盖。"
              }
              vertical
            >
              <Textarea
                rows={8}
                placeholder={"contract=契约\nlane=泳道\nQingyi=保留原文"}
                value={importText}
                onValueInput={setImportText}
              />
            </SettingRow>
            <div class="actions" style={{ justifyContent: "flex-end", marginTop: "16px" }}>
              <Button size="sm" variant="ghost" onClick={requestCancel}>
                {en ? "Cancel" : "取消"}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                busy={store.isBusy("glossary:import")}
                onClick={() => void handleImportSeed()}
              >
                {en ? "Import" : "导入"}
              </Button>
            </div>
          </>
        )}
      </Dialog>
    </>
  );
}
