import { useEffect, useMemo, useState } from "preact/hooks";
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
import {
  filterGlossaryEntries,
  formatCurateModelValue,
  formatGlossarySourceLabel,
  parseCurateModelValue,
  selectGlossaryPrimaryAction,
  validateGlossaryCurateConfig,
  type GlossaryCurateConfigView,
  type GlossaryEntryView,
  type GlossaryListResponse,
  type GlossarySourceFilter,
} from "../glossary-view";
import { formatOperationKind, pickOperation } from "../operation-labels";
import type { OperationItem } from "../types";
import { DataTable, EmptyState, Tag } from "../ui/primitives";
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
  auto_adopt_mode: "high_confidence",
};

export function GlossarySection({
  targetLang,
  operations,
  uiLang,
  onRefreshStatus,
}: {
  targetLang: string;
  operations: readonly OperationItem[];
  uiLang: UiLang;
  onRefreshStatus: () => Promise<void>;
}) {
  const en = uiLang === "en";
  const store = useFeedbackStore();

  const [resp, setResp] = useState<GlossaryListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [sourceFilter, setSourceFilter] = useState<GlossarySourceFilter>("all");
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editingText, setEditingText] = useState("");

  // Add term dialog
  const [addOpen, setAddOpen] = useState(false);
  const [newEN, setNewEN] = useState("");
  const [newTrans, setNewTrans] = useState("");
  const [newKeep, setNewKeep] = useState(false);

  // Import seed dialog
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");

  // Curate config state
  const [curateCfg, setCurateCfg] = useState<GlossaryCurateConfigView>(DEFAULT_CURATE_CFG);
  const [curateSaved, setCurateSaved] = useState<GlossaryCurateConfigView>(DEFAULT_CURATE_CFG);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const loadGlossary = async (options?: { silent?: boolean }) => {
    try {
      const qs = new URLSearchParams({ target_lang: targetLang || "zh-CN" });
      const data = await api<GlossaryListResponse>(
        `/api/v1/glossary?${qs.toString()}`,
        undefined,
        { silent: options?.silent },
      );
      setResp(data);
      const cfg = { ...DEFAULT_CURATE_CFG, ...(data.curate_config || {}) };
      setCurateCfg(cfg);
      setCurateSaved(cfg);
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

  useEffect(() => {
    if (curateOp && (curateOp.state === "success" || curateOp.state === "failed")) {
      void loadGlossary({ silent: true });
    }
  }, [curateOp?.id, curateOp?.state]);

  const filteredEntries = useMemo(
    () => filterGlossaryEntries(resp?.entries || [], { source: sourceFilter, query }),
    [resp?.entries, sourceFilter, query],
  );

  const pendingCount = resp?.counts?.pending ?? 0;
  const primaryAction = selectGlossaryPrimaryAction(pendingCount);
  const curateDirty = JSON.stringify(curateCfg) !== JSON.stringify(curateSaved);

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

  const resolvedDefaultModel = useMemo(
    () => (resp?.curate_models || []).find((m) => m.is_default) || (resp?.curate_models || [])[0] || null,
    [resp?.curate_models],
  );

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
      toast(en ? "Term added." : "已添加术语。", "success");
    });

  const handleSaveInline = (entry: GlossaryEntryView) =>
    runTracked({ key: `glossary:save:${entry.id}`, scope: "glossary", lang: uiLang }, async () => {
      const nextTrans = editingText.trim();
      if (!entry.keep_original && !nextTrans) return;
      await api("/api/v1/glossary/save", {
        id: entry.id,
        en: entry.en,
        target_lang: entry.target_lang,
        translation: entry.keep_original ? "" : nextTrans,
        keep_original: entry.keep_original,
        source: "manual",
        status: entry.status === "pending" ? "active" : entry.status,
      });
      setEditingId(null);
      setEditingText("");
      await loadGlossary();
      toast(en ? "Term updated." : "术语已更新。", "success");
    });

  const handleToggleKeep = (entry: GlossaryEntryView, keep: boolean) =>
    runTracked({ key: `glossary:keep:${entry.id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/save", {
        id: entry.id,
        en: entry.en,
        target_lang: entry.target_lang,
        translation: keep ? "" : entry.translation || entry.en,
        keep_original: keep,
        source: "manual",
        status: entry.status,
      });
      await loadGlossary();
    });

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
      toast(en ? "Term deleted." : "已删除术语。", "info");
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
      );
    });

  const handleReject = (id: number) =>
    runTracked({ key: `glossary:reject:${id}`, scope: "glossary", lang: uiLang }, async () => {
      await api("/api/v1/glossary/reject", { id });
      await loadGlossary();
    });

  const handleImportSeed = () =>
    runTracked({ key: "glossary:import", scope: "glossary", lang: uiLang }, async () => {
      const text = importText.trim();
      if (!text) return;
      let res: { added: number; skipped_manual: number; skipped_limit: number; skipped_invalid: number };
      if (text.startsWith("[") || text.startsWith("{")) {
        const parsed = JSON.parse(text);
        res = await api("/api/v1/glossary/import", parsed);
      } else {
        res = await api("/api/v1/glossary/import", {
          target_lang: targetLang || "zh-CN",
          format: "text",
          text,
        });
      }
      setImportText("");
      setImportOpen(false);
      await loadGlossary();
      toast(
        en
          ? `Imported ${res.added} seed term(s) for review.`
          : `已导入 ${res.added} 条种子词条待确认${res.skipped_manual ? `（跳过手动 ${res.skipped_manual} 条）` : ""}。`,
        "success",
      );
    });

  const handleSaveCurateConfig = () =>
    runTracked({ key: "glossary:save-curate", scope: "glossary-curate", lang: uiLang }, async () => {
      const errField = validateGlossaryCurateConfig(curateCfg);
      if (errField) {
        feedbackStore.setBanner("glossary-curate", {
          tone: "error",
          message: en
            ? "Invalid curation schedule or daily limit (0–500)."
            : "整理设置无效：请检查时间窗（HH:MM）、间隔小时（1–168）和每日上限（0–500）。",
        });
        return;
      }
      feedbackStore.clearBanner("glossary-curate");
      await api("/api/v1/glossary/curate/config", curateCfg);
      await loadGlossary();
      toast(en ? "Curation settings saved." : "整理设置已保存。", "success");
    });

  const handleRunCurate = () =>
    runTracked({ key: "glossary:run-curate", scope: "glossary-curate", lang: uiLang }, async () => {
      feedbackStore.clearBanner("glossary-curate");
      await api("/api/v1/glossary/curate/run", {});
      await onRefreshStatus();
    });

  const handleTestCurateModel = () =>
    runTracked({ key: "glossary:test-curate", scope: "glossary-curate", lang: uiLang }, async () => {
      const chId = curateCfg.channel_id || resolvedDefaultModel?.channel_id || "";
      const model = curateCfg.model || resolvedDefaultModel?.model || "";
      if (!chId) {
        setTestResult({
          ok: false,
          text: en ? "No cloud channel available to test." : "没有可测试的云端渠道。",
        });
        return;
      }
      setTestResult(null);
      const r = await api<{ ok: boolean; latency_ms?: number; error?: string }>(
        "/api/v1/channels/test",
        { id: chId, model },
      );
      if (r.ok) {
        setTestResult({
          ok: true,
          text: en ? `OK · ${r.latency_ms ?? 0} ms` : `测试通过 · ${r.latency_ms ?? 0} ms`,
        });
      } else {
        setTestResult({
          ok: false,
          text: r.error || (en ? "Test failed" : "测试失败"),
        });
      }
    });

  const handleUndoBatch = (batchId: string) =>
    runTracked({ key: `glossary:undo:${batchId}`, scope: "glossary-curate", lang: uiLang }, async () => {
      const r = await api<{ reverted: number }>("/api/v1/glossary/batches/undo", { batch_id: batchId });
      await loadGlossary();
      toast(
        en ? `Reverted ${r.reverted} change(s).` : `已撤销本次整理（回滚 ${r.reverted} 条）。`,
        "info",
      );
    });

  const handleCancelCurateOp = (op: OperationItem) =>
    runTracked({ key: `op:cancel:${op.id}`, scope: "glossary-curate", lang: uiLang }, async () => {
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefreshStatus();
    });

  const latestBatch = resp?.batches?.[0] || null;
  const counts = resp?.counts;

  return (
    <>
      <FeedbackBanner scope="glossary" lang={uiLang} />
      <SettingGroup
        title={en ? "Glossary" : "术语表"}
        description={
          en
            ? `Fixed terms matched whole-word with English inflections. ${counts?.total ?? 0} / ${resp?.limit ?? 2000} entries.`
            : `整词匹配（含英文复数与 -ing/-ed 变形），仅注入本段命中的词条。当前 ${counts?.total ?? 0} / ${resp?.limit ?? 2000} 条。`
        }
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              icon={<IconPlus size={14} />}
              onClick={() => setAddOpen(true)}
            >
              {en ? "Add term" : "新增术语"}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setImportOpen(true)}
            >
              {en ? "Import seed" : "导入种子"}
            </Button>
            {pendingCount > 0 ? (
              <Button
                size="sm"
                variant={primaryAction === "adopt_all" ? "primary" : "secondary"}
                icon={<IconCheck size={14} />}
                busy={store.isBusy("glossary:adopt-all")}
                onClick={() => void handleAdoptAll()}
              >
                {en ? `Adopt all (${pendingCount})` : `采纳全部待确认（${pendingCount}）`}
              </Button>
            ) : null}
          </>
        }
        padded
      >
        <div
          style={{
            display: "flex",
            gap: "12px",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            marginBottom: "12px",
          }}
        >
          <SegmentedControl
            value={sourceFilter}
            ariaLabel={en ? "Filter glossary by source" : "按来源筛选术语"}
            onChange={setSourceFilter}
            options={[
              { value: "all", label: en ? "All" : "全部" },
              { value: "manual", label: en ? "Manual" : "手动" },
              { value: "auto", label: en ? "Auto" : "自动" },
              { value: "seed", label: en ? "Seed" : "种子" },
              { value: "pending", label: en ? `Pending (${pendingCount})` : `待确认 (${pendingCount})` },
            ]}
          />
          <div style={{ width: "220px" }}>
            <SearchInput
              value={query}
              placeholder={en ? "Search term or translation" : "搜索英文或译名"}
              en={en}
              onValueInput={setQuery}
            />
          </div>
        </div>

        {(resp?.protected_terms?.length ?? 0) > 0 ? (
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center", marginBottom: "12px" }}>
            <span class="hint">{en ? "Kept as-is (deduped):" : "原样保留术语（已去重）："}</span>
            {resp!.protected_terms.map((term) => (
              <Tag key={term}>{term}</Tag>
            ))}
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
          <DataTable
            label={en ? "Glossary entries" : "术语表"}
            rows={filteredEntries}
            rowKey={(e) => String(e.id)}
            columns={[
              {
                key: "en",
                header: en ? "Term" : "英文术语",
                render: (e) => (
                  <div>
                    <div style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" }}>
                      <strong>{e.en}</strong>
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
                    {e.status === "pending" && e.examples?.length > 0 ? (
                      <div class="hint" style={{ marginTop: "4px" }}>
                        {e.examples.slice(0, 2).join(" / ")}
                      </div>
                    ) : null}
                  </div>
                ),
              },
              {
                key: "translation",
                header: en ? "Translation" : "固定译名",
                render: (e) => {
                  if (e.keep_original) {
                    return <Tag>{en ? "Keep original" : "保留原文"}</Tag>;
                  }
                  if (editingId === e.id) {
                    return (
                      <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                        <TextInput
                          value={editingText}
                          onValueInput={setEditingText}
                          aria-label={en ? `Edit ${e.en}` : `编辑 ${e.en}`}
                        />
                        <Button
                          size="sm"
                          variant="secondary"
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
                          }}
                        >
                          {en ? "Cancel" : "取消"}
                        </Button>
                      </div>
                    );
                  }
                  return (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setEditingId(e.id);
                        setEditingText(e.translation);
                      }}
                    >
                      {e.translation || "—"}
                    </Button>
                  );
                },
              },
              {
                key: "keep",
                header: en ? "Keep" : "保留原文",
                align: "center",
                width: "84px",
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
                width: "160px",
                render: (e) => (
                  <div style={{ display: "inline-flex", gap: "4px", alignItems: "center" }}>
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
        )}
      </SettingGroup>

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
            <Button
              size="sm"
              variant="secondary"
              disabled={curateRunning}
              busy={store.isBusy("glossary:run-curate")}
              onClick={() => void handleRunCurate()}
            >
              {curateRunning ? (en ? "Curating…" : "整理中…") : en ? "Curate now" : "立即整理"}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={!curateDirty}
              busy={store.isBusy("glossary:save-curate")}
              onClick={() => void handleSaveCurateConfig()}
            >
              {en ? "Save settings" : "保存整理设置"}
            </Button>
          </>
        }
      >
        <SettingRow title={en ? "Enable scheduled curation" : "启用定时整理"}>
          <Switch
            checked={curateCfg.enabled}
            onChange={(enabled) => setCurateCfg((prev) => ({ ...prev, enabled }))}
          />
        </SettingRow>
        <SettingRow
          title={en ? "Curation model" : "整理模型"}
          description={testResult ? testResult.text : undefined}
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
                  setCurateCfg((prev) => ({ ...prev, ...parsed }));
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
            onChange={(frequency) => setCurateCfg((prev) => ({ ...prev, frequency }))}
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
              onValueInput={(v) => setCurateCfg((prev) => ({ ...prev, interval_hours: Number(v) || 1 }))}
            />
          </SettingRow>
        ) : null}
        <SettingRow title={en ? "Schedule window" : "运行时段"} controlWidth="wide">
          <SegmentedControl
            value={curateCfg.schedule_mode}
            ariaLabel={en ? "Schedule window mode" : "运行时段"}
            onChange={(schedule_mode) => setCurateCfg((prev) => ({ ...prev, schedule_mode }))}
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
                onValueInput={(window_start) => setCurateCfg((prev) => ({ ...prev, window_start }))}
              />
              <span>–</span>
              <TextInput
                value={curateCfg.window_end}
                placeholder="06:00"
                aria-label={en ? "Window end" : "结束时间"}
                onValueInput={(window_end) => setCurateCfg((prev) => ({ ...prev, window_end }))}
              />
            </div>
          </SettingRow>
        ) : null}
        <SettingRow
          title={en ? "Daily API call limit" : "每日调用上限"}
          description={
            resp?.curate_state
              ? (() => {
                  const now = new Date();
                  const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
                  const used = resp.curate_state.daily_day === todayLocal ? resp.curate_state.daily_calls : 0;
                  return en ? `Used today: ${used}` : `今日已用 ${used} 次`;
                })()
              : undefined
          }
          controlWidth="narrow"
        >
          <NumberStepper
            en={en}
            name={en ? "Daily call limit" : "每日调用上限"}
            unit={en ? "calls" : "次"}
            min={0}
            max={500}
            value={curateCfg.daily_call_limit}
            onValueInput={(v) => setCurateCfg((prev) => ({ ...prev, daily_call_limit: Number(v) }))}
          />
        </SettingRow>
        <SettingRow title={en ? "Auto-adopt rule" : "自动生效门槛"} controlWidth="wide">
          <Select
            value={curateCfg.auto_adopt_mode}
            onValueChange={(val) =>
              setCurateCfg((prev) => ({
                ...prev,
                auto_adopt_mode: val === "all_pending" ? "all_pending" : "high_confidence",
              }))
            }
            options={[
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
        {latestBatch ? (
          <SettingRow
            title={en ? "Last curation batch" : "最近整理记录"}
            description={
              latestBatch.status === "skipped"
                ? (() => {
                    const reasonMap: Record<string, [string, string]> = {
                      no_new_cache: ["无新缓存，无需整理", "No new cache entries"],
                      daily_limit_reached: ["已达每日调用上限", "Daily call limit reached"],
                      curate_model_unavailable: ["整理模型不可用", "Curation model unavailable"],
                      no_candidates: ["未发现新的高频候选术语", "No new candidate terms"],
                    };
                    const pair = reasonMap[latestBatch.reason || ""];
                    const msg = pair ? (en ? pair[1] : pair[0]) : en ? "Unknown" : "未知";
                    return en ? `Skipped: ${msg}` : `已跳过：${msg}`;
                  })()
                : latestBatch.status === "undone"
                  ? en
                    ? "Undone"
                    : "已撤销"
                  : en
                    ? `Added ${latestBatch.added_count}, updated ${latestBatch.updated_count}, pending ${latestBatch.pending_count}, ${latestBatch.calls_used} call(s)`
                    : `新增 ${latestBatch.added_count} 条、修改 ${latestBatch.updated_count} 条、待确认 ${latestBatch.pending_count} 条、用掉 ${latestBatch.calls_used} 次调用`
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
