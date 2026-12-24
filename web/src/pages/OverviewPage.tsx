import { useEffect, useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconChevronRight,
  IconExternalLink,
  IconPlay,
  IconRefresh,
  IconSquare,
  IconTranslate,
  MetricGrid,
  SettingGroup,
  SettingRow,
  feedbackStore,
  formatBytes,
  resolveError,
  runTracked,
  useFeedbackStore,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../api";
import { OperationProgress } from "../components/OperationProgress";
import { StatsCard } from "../components/StatsCard";
import {
  computeRouteMetrics,
  deriveChannelStatus,
  deriveLocalStatus,
  isLocalStandby,
  isRouteParticipating,
  pickLastTest,
  type RouteRowLike,
} from "../channel-status";
import { formatBackend, formatRuntimeState, formatStage, t, toUiLang, type ManagerLocale } from "../i18n";
import {
  pickDeploymentFallbackOp,
  resolveTaskTriggerError,
} from "../long-task";
import { formatOperationKind } from "../operation-labels";
import { LOCAL_ROUTE_ID } from "../llm-types";
import { countdown, formatCount, relativeTime } from "../llm-api";
import type { LiveSnapshot, OperationItem, RouteId, StatusResponse } from "../types";
import { PageHeader, Section, StatusDot, Tag, type Tone } from "../ui/primitives";

export function OverviewPage({
  data,
  live,
  locale,
  active = true,
  onRefresh,
  onNavigate,
}: {
  data: StatusResponse;
  live?: LiveSnapshot | null;
  locale: ManagerLocale;
  active?: boolean;
  onRefresh: () => Promise<void>;
  onNavigate: (route: RouteId) => void;
}) {
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const [testSample, setTestSample] = useState<{ latencyMs: number; output: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const st = data.status;
  const hasEngine = Boolean(data.settings.engine);
  const hasModel = Boolean(data.model_revision);
  const ready = hasEngine && hasModel;
  const isRunning = st.state === "running";
  const isTransitioning = st.state === "starting" || st.state === "loading";
  const isCooldown = st.state === "cooldown";
  const isFailed = st.state === "failed";

  const stateTone: Tone = !ready
    ? "off"
    : isRunning
      ? "ok"
      : isFailed || isCooldown
        ? "error"
        : isTransitioning
          ? "busy"
          : "off";
  const stateText = !ready
    ? en
      ? "Runtime & model not downloaded"
      : "未下载运行时和模型"
    : isTransitioning
      ? formatStage(locale, st.stage) || formatRuntimeState(locale, st.state)
      : formatRuntimeState(locale, st.state);

  const defaultDep = data.deployments.find((d) => d.default) || null;
  const fallbackOp = pickDeploymentFallbackOp(data.operations, defaultDep);
  const fallbackRunning = fallbackOp?.state === "running";

  const handleCancelOp = (op: OperationItem) =>
    runTracked({ key: `op:cancel:${op.id}`, scope: "overview", lang: uiLang }, async () => {
      await api("/api/v1/tasks/cancel", { id: op.id });
      await onRefresh();
    });

  const handleRuntimeAction = (action: "start" | "stop" | "restart" | "fallback-cpu") =>
    runTracked({ key: `overview:${action}`, scope: "overview", lang: uiLang }, async () => {
      try {
        feedbackStore.clearBanner("overview");
        if (action === "fallback-cpu") {
          await api("/api/v1/runtime/fallback-cpu", { id: "" });
        } else {
          await api(`/api/v1/runtime/${action}`, {});
        }
        await onRefresh();
      } catch (err) {
        const resolved = resolveTaskTriggerError(err, uiLang);
        if (!resolved.cancelled) {
          feedbackStore.setBanner("overview", {
            tone: "error",
            message: resolved.message,
            detail: resolved.detail,
          });
        }
      }
    });

  const handleQuickTest = () =>
    runTracked({ key: "overview:test", scope: "overview", lang: uiLang }, async () => {
      const started = performance.now();
      const res = await api<{ segments: { translation?: string }[] }>("/api/v1/translate", {
        text: "Local inference keeps your reading fast and private.",
        routing: "local-only",
        target_lang: "zh-CN",
      });
      const elapsed = Math.round(performance.now() - started);
      const out = res.segments?.[0]?.translation || "";
      setTestSample({ latencyMs: elapsed, output: out });
      feedbackStore.setBanner("overview", {
        tone: "success",
        message: en ? `Local model works (${elapsed} ms): "${out}"` : `本地模型可用（${elapsed} ms）：「${out}」`,
      });
      await onRefresh();
    });

  const activeDeployments = data.deployments.filter((d) => d.status.state === "running").length;

  // 路由概览：按 route_order 列前几个，状态取 route_health。
  const channels = data.channels || [];
  const health = data.route_health || {};
  const hasCooldown =
    Boolean(isCooldown && st.cooldown_until && Date.parse(st.cooldown_until) > Date.now()) ||
    Object.values(health).some(
      (h) => h.state === "cooldown" && h.until && Date.parse(h.until) > Date.now(),
    );

  useEffect(() => {
    if (!active || !hasCooldown) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [active, hasCooldown]);

  const routeOrder = data.route_order || [LOCAL_ROUTE_ID];
  const routeRows: RouteRowLike[] = routeOrder
    .map((id): RouteRowLike | null => {
      if (id === LOCAL_ROUTE_ID) return { id, inRoute: true };
      const ch = channels.find((c) => c.id === id);
      return ch ? { id, inRoute: true, channel: ch } : null;
    })
    .filter((r): r is RouteRowLike => r !== null);
  const routeMetrics = computeRouteMetrics(routeRows, {
    localDeployed: ready,
    primaryRoute: data.primary_route,
  });

  const routes = routeRows.map((row) => {
    const participating = isRouteParticipating(row, ready);
    if (row.id === LOCAL_ROUTE_ID) {
      const local = deriveLocalStatus({
        hasModel,
        hasEngine,
        autoStart: Boolean(data.settings.auto_start),
        state: st.state,
        stateLabel: isTransitioning
          ? formatStage(locale, st.stage) || formatRuntimeState(locale, st.state)
          : formatRuntimeState(locale, st.state),
        error: st.error,
        health: health[LOCAL_ROUTE_ID],
        backend: st.backend || data.selected_backend,
        standby: isLocalStandby({
          rows: routeRows,
          health,
          localDeployed: ready,
          localState: st.state,
          primaryRoute: data.primary_route,
        }),
        now,
        en,
      });
      return {
        id: row.id,
        name: en ? "Local model" : "本地模型",
        model: data.settings.model,
        tone: local.tone,
        text: local.text,
        detail: local.detail,
        participating,
        orderLabel: routeMetrics.orderLabels[row.id] ?? "–",
      };
    }
    const ch = row.channel!;
    const derived = deriveChannelStatus({
      channel: ch,
      inRoute: row.inRoute,
      health: health[row.id],
      lastTest: pickLastTest(ch),
      now,
      en,
    });
    return {
      id: row.id,
      name: ch.label,
      model: ch.kind === "deepl" ? "DeepL" : ch.model || "",
      tone: derived.tone,
      text: derived.text,
      detail: derived.detail,
      participating,
      orderLabel: routeMetrics.orderLabels[row.id] ?? "–",
    };
  });

  const grants = data.extension?.grants || [];
  const online = grants.filter((g) => g.connected_recent);
  const ts = data.translation_store;

  return (
    <section class="panel mg-section">
      {data.recovered_from_backup ? (
        <div class="feedback-banner" data-tone="warning" role="status">
          {en
            ? "Settings were damaged and have been restored from the automatic backup."
            : "设置文件损坏，已自动从备份恢复。"}
        </div>
      ) : null}
      {data.evicted_deployments && data.evicted_deployments.length > 0 ? (
        <div class="feedback-banner" data-tone="info" role="status">
          {en
            ? `Idle deployments were stopped to free memory: ${data.evicted_deployments.join(", ")}`
            : `为腾出内存，已停止空闲实例：${data.evicted_deployments.join("、")}`}
        </div>
      ) : null}

      <PageHeader
        title={t(locale, "navOverview")}
        meta={
          <>
            <StatusDot tone={stateTone}>{stateText}</StatusDot>
            {st.degraded_cpu ? <StatusDot tone="warn">{en ? "Running on CPU" : "已回退到 CPU"}</StatusDot> : null}
          </>
        }
        actions={
          !ready ? (
            <Button size="sm" variant="primary" onClick={() => onNavigate("models")}>
              {en ? "Go to Models & Runtime" : "去模型与运行时下载"}
            </Button>
          ) : (
            <>
              {isRunning ? (
                <Button
                  size="sm"
                  icon={<IconRefresh size={14} />}
                  busy={store.isBusy("overview:restart")}
                  onClick={() => void handleRuntimeAction("restart")}
                >
                  {en ? "Restart" : "重启"}
                </Button>
              ) : null}
              {isRunning || isTransitioning ? (
                <Button
                  size="sm"
                  variant="danger"
                  icon={<IconSquare size={14} />}
                  busy={store.isBusy("overview:stop")}
                  onClick={() => void handleRuntimeAction("stop")}
                >
                  {isTransitioning ? (en ? "Cancel" : "取消启动") : en ? "Stop" : "停止"}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  icon={<IconPlay size={14} />}
                  busy={store.isBusy("overview:start")}
                  onClick={() => void handleRuntimeAction("start")}
                >
                  {isCooldown ? (en ? "Retry now" : "立即重试") : en ? "Start" : "启动"}
                </Button>
              )}
            </>
          )
        }
      />

      <FeedbackBanner scope="overview" lang={uiLang} />

      {fallbackOp && fallbackOp.state !== "success" ? (
        <OperationProgress
          op={fallbackOp}
          kindLabel={formatOperationKind("fallback_cpu", uiLang)}
          lang={uiLang}
          busyCancel={store.isBusy(`op:cancel:${fallbackOp.id}`)}
          busyRetry={store.isBusy("overview:fallback-cpu")}
          onCancel={
            fallbackOp.state === "running"
              ? () => void handleCancelOp(fallbackOp)
              : undefined
          }
          onRetry={
            fallbackOp.state === "failed" ||
            fallbackOp.state === "interrupted" ||
            fallbackOp.state === "cancelled"
              ? () => void handleRuntimeAction("fallback-cpu")
              : undefined
          }
        />
      ) : null}

      {st.error && ready ? (
        <div class="feedback-banner" data-tone="error" role="alert">
          <div class="feedback-banner-row">
            <div class="feedback-banner-content">
              <strong>{resolveError(st.error, uiLang).message}</strong>
              {st.cooldown_until ? (
                <span>
                  {" "}
                  {en
                    ? `Retrying in ${countdown(st.cooldown_until, now) || "0s"} (${new Date(st.cooldown_until).toLocaleTimeString()}).`
                    : `将在 ${countdown(st.cooldown_until, now) || "0s"} 后自动重试（${new Date(st.cooldown_until).toLocaleTimeString()}）。`}
                </span>
              ) : null}
              {(isFailed || isCooldown) && data.selected_backend !== "cpu" ? (
                <>
                  {" "}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={fallbackRunning}
                    busy={store.isBusy("overview:fallback-cpu")}
                    onClick={() => void handleRuntimeAction("fallback-cpu")}
                  >
                    {fallbackRunning
                      ? en
                        ? "Switching to CPU…"
                        : "正在切换至 CPU…"
                      : en
                        ? "Use CPU instead"
                        : "改用 CPU"}
                  </Button>
                </>
              ) : null}
            </div>
          </div>
          {st.detail || st.last_failure?.log_tail ? (
            <details class="feedback-details">
              <summary>
                <span>{en ? "Engine log" : "引擎日志"}</span>
                <IconChevronRight size={14} class="ds-chevron" />
              </summary>
              <div class="ds-disclosure-body">
                <pre>{st.last_failure?.log_tail || st.detail}</pre>
              </div>
            </details>
          ) : null}
        </div>
      ) : null}

      <div class="overview-metrics">
      <MetricGrid
        items={[
          { label: en ? "Default model" : "默认模型", value: st.model || data.settings.model || t(locale, "unknown") },
          { label: en ? "Backend" : "加速后端", value: formatBackend(locale, st.backend || data.selected_backend) },
          {
            label: en ? "Running instances" : "运行实例",
            value: `${activeDeployments}/${data.deployments.length}`,
          },
          {
            label: en ? "Total requests" : "累计请求",
            value: formatCount(st.requests ?? 0, en),
          },
          {
            label: en ? "Cached entries" : "缓存条数",
            value: ts ? formatCount(ts.model_entries, en) : t(locale, "unknown"),
          },
          {
            label: en ? "Cache size" : "缓存占用",
            value: ts ? formatBytes(ts.model_cache_bytes, uiLang) : t(locale, "unknown"),
          },
        ]}
      />
      </div>

      {!ready ? (
        <SettingGroup title={en ? "Get started" : "开始使用"}>
          <SettingRow
            title={en ? "1. Inference runtime" : "1. 推理运行时"}
            description={
              hasEngine
                ? `${en ? "Installed" : "已安装"} · ${data.settings.engine_version || data.settings.engine}`
                : en
                  ? "Matched to your hardware: CUDA, Metal or CPU."
                  : "按本机硬件自动选择 CUDA、Metal 或 CPU 版本。"
            }
          >
            {hasEngine ? (
              <StatusDot tone="ok">{en ? "Ready" : "已就绪"}</StatusDot>
            ) : (
              <Button size="sm" variant="secondary" onClick={() => onNavigate("models")}>
                {en ? "Install" : "去安装"}
              </Button>
            )}
          </SettingRow>
          <SettingRow
            title={en ? "2. Translation model" : "2. 翻译模型"}
            description={
              hasModel
                ? data.settings.model
                : en
                  ? "HY-MT1.5-1.8B Q4_K_M (about 1.1 GiB) runs well even without a GPU."
                  : "推荐 HY-MT1.5-1.8B Q4_K_M（约 1.1 GiB），没有独显也能流畅运行。"
            }
          >
            {hasModel ? (
              <StatusDot tone="ok">{en ? "Ready" : "已就绪"}</StatusDot>
            ) : (
              <Button size="sm" variant="secondary" onClick={() => onNavigate("models")}>
                {en ? "Download" : "去下载"}
              </Button>
            )}
          </SettingRow>
        </SettingGroup>
      ) : (
        <SettingGroup title={en ? "Local model" : "本地模型"}>
          <SettingRow
            title={en ? "Self-check" : "自检"}
            description={
              testSample
                ? en
                  ? `${testSample.latencyMs} ms · "${testSample.output}"`
                  : `${testSample.latencyMs} ms ·「${testSample.output}」`
                : en
                  ? "Translates one sentence with the local model only."
                  : "只用本地模型翻译一句话，确认能用。"
            }
          >
            <Button size="sm" busy={store.isBusy("overview:test")} onClick={handleQuickTest}>
              {en ? "Run" : "运行"}
            </Button>
          </SettingRow>
          <SettingRow title={en ? "Translator" : "翻译工作台"} description={en ? "Paste text or an image." : "粘贴文字或图片翻译。"}>
            <span style={{ display: "inline-flex", gap: "8px" }}>
              {isRunning ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<IconExternalLink size={14} />}
                  onClick={async () => {
                    if (isDesktopMode) await nativeCommand("open-ui", "");
                    else window.open("/ui", "_blank", "noopener,noreferrer");
                  }}
                >
                  WebUI
                </Button>
              ) : null}
              <Button size="sm" icon={<IconTranslate size={14} />} onClick={() => onNavigate("translate")}>
                {en ? "Open" : "打开"}
              </Button>
            </span>
          </SettingRow>
        </SettingGroup>
      )}

      <Section
        title={en ? "Route" : "翻译路由"}
        description={en ? "Paragraphs try these in order." : "每段译文按这个顺序尝试。"}
        actions={
          <Button size="sm" variant="ghost" onClick={() => onNavigate("channels")}>
            {en ? "Manage" : "管理"}
            <IconChevronRight size={14} />
          </Button>
        }
        flush
      >
        <ol class="rt-list" aria-label={en ? "Route order" : "路由顺序"}>
          {routes.slice(0, 5).map((r) => (
            <li
              key={r.id}
              class="rt-row"
              data-disabled={!r.participating ? "" : undefined}
              style={{ gridTemplateColumns: "24px minmax(0, 1fr) minmax(0, 1fr) auto", minHeight: "48px", paddingInlineStart: "16px" }}
            >
              <span class="rt-order" aria-hidden={!r.participating ? "true" : undefined}>{r.orderLabel}</span>
              <span class="rt-name">{r.name}</span>
              <span class="rt-model-name ui-muted">{r.model}</span>
              <StatusDot tone={r.tone} title={r.detail}>{r.text}</StatusDot>
            </li>
          ))}
        </ol>
        {routes.length <= 1 ? (
          <div class="rt-foot">
            <span class="rt-foot-desc">
              {en
                ? "Only the local model is set up. Add a cloud channel as a fallback while it starts."
                : "目前只有本地模型。可以加一个云端渠道，在本地模型启动时顶上。"}
            </span>
            <Button size="sm" onClick={() => onNavigate("channels")}>
              {en ? "Add channel" : "添加渠道"}
            </Button>
          </div>
        ) : routes.length > 5 ? (
          <div class="rt-foot">
            <span class="rt-foot-desc">{en ? `${routes.length - 5} more` : `还有 ${routes.length - 5} 个`}</span>
          </div>
        ) : null}
      </Section>

      <StatsCard active={active} locale={locale} statsVersion={live?.stats_version} />

      <SettingGroup
        title={en ? "Clients" : "客户端"}
        actions={
          <Button size="sm" variant="ghost" onClick={() => onNavigate("connection")}>
            {en ? "Manage" : "管理"}
            <IconChevronRight size={14} />
          </Button>
        }
      >
        <SettingRow
          title={
            grants.length
              ? en
                ? `${grants.length} paired · ${online.length} online`
                : `已配对 ${grants.length} 个 · ${online.length} 个在线`
              : en
                ? "No clients yet"
                : "还没有客户端"
          }
          description={
            grants.length
              ? online.length
                ? online.map((g) => g.label || g.client_id || g.extension_id).join("、")
                : `${en ? "Last seen" : "最近在线"}：${relativeTime(
                    grants
                      .map((g) => g.last_seen_at)
                      .filter(Boolean)
                      .sort()
                      .pop(),
                    en,
                  )}`
              : en
                ? "Pair the browser extension or T3 PowerTools to translate pages through mistral."
                : "配对浏览器扩展或 T3 PowerTools 后，网页翻译会走 mistral。"
          }
        >
          {data.extension?.bundle_version ? (
            <Tag
              title={
                en
                  ? "Bundled browser extension version shipped with mistral"
                  : "mistral 随附的轻译浏览器扩展版本"
              }
            >
              {en
                ? `Bundled ext v${data.extension.bundle_version}`
                : `随附扩展 v${data.extension.bundle_version}`}
            </Tag>
          ) : null}
        </SettingRow>
      </SettingGroup>
    </section>
  );
}
