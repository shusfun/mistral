import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconPlus,
  IconRefresh,
  IconTrash,
  StateBlock,
  Switch,
  confirmAction,
  createRequestGate,
  feedbackStore,
  resolveError,
  toast,
} from "@shared/design-system";
import { ApiError } from "../api";
import {
  applySavedChannelTest,
  buildTestRowFeedback,
  channelPushSignature,
  classifyChannelErrorTone,
  coldStartBlockReason,
  computeRouteMetrics,
  deriveChannelStatus,
  deriveLocalStatus,
  formatConcurrencyLine,
  isLocalStandby,
  formatChannelModelLabel,
  formatRouteSummary,
  normalizeErrorDetail,
  pickLastTest,
  probeErrorMessage,
  type ChannelRowFeedback,
  type LastTestSummary,
} from "../channel-status";
import { ChannelEditor, type TestOutcome } from "../components/ChannelEditor";
import { formatRuntimeState, type ManagerLocale } from "../i18n";
import { effectiveProtocol, llmApi, protocolLabel, relativeTime } from "../llm-api";
import { LOCAL_ROUTE_ID, type ChannelView, type ChannelsResponse, type RouteHealth } from "../llm-types";
import type { RouteId, StatusResponse } from "../types";
import { IconArrowDown, IconArrowUp, IconEdit, IconFlask, IconGrip, IconRoute } from "../ui/icons";
import { Menu } from "../ui/overlays";
import { EmptyState, IconButton, PageHeader, Section, Skeleton, StatusDot, Tag } from "../ui/primitives";

interface RouteRow {
  id: string;
  inRoute: boolean;
  channel?: ChannelView;
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

type RowFeedback = ChannelRowFeedback;

export function ChannelsPage({
  data,
  subPath = "",
  onConsumeSubPath,
  locale,
  onNavigate,
  active = true,
}: {
  data: StatusResponse;
  subPath?: string;
  onConsumeSubPath?: () => void;
  locale: ManagerLocale;
  onNavigate: (route: RouteId, subPath?: string) => void;
  active?: boolean;
}) {
  const en = locale === "en-US";
  const lang = en ? "en" : "zh-CN";
  const [state, setState] = useState<ChannelsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ channel?: ChannelView } | null>(null);
  const [tests, setTests] = useState<Record<string, TestOutcome>>({});
  const [rowFeedback, setRowFeedback] = useState<Record<string, RowFeedback>>({});
  const [testingIds, setTestingIds] = useState<Record<string, boolean>>({});
  const [fetchingIds, setFetchingIds] = useState<Record<string, boolean>>({});
  const [dragId, setDragId] = useState<string | null>(null);
  const [armedId, setArmedId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; pos: "before" | "after" } | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const mountedRef = useRef(true);
  const loadGate = useRef(createRequestGate());
  const orderGate = useRef(createRequestGate());
  const hasStateRef = useRef(false);
  hasStateRef.current = state !== null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadGate.current.abort();
      orderGate.current.abort();
    };
  }, []);

  const load = async (options?: { silent?: boolean }) => {
    const ticket = loadGate.current.next();
    try {
      const next = await llmApi.listChannels({ signal: ticket.signal, silent: options?.silent });
      if (!mountedRef.current || !ticket.isCurrent()) return;
      setState(next);
      setLoadError(null);
      feedbackStore.clearBanner("channels");
    } catch (err) {
      if (!mountedRef.current || !ticket.isCurrent()) return;
      const msg = resolveError(err, lang).message;
      setLoadError(msg);
      if (hasStateRef.current) {
        feedbackStore.setBanner("channels", {
          tone: "error",
          message: `${en ? "Could not refresh channels" : "刷新渠道列表失败"}：${msg}`,
        });
      }
    }
  };

  useEffect(() => {
    void load({ silent: true });
  }, []);

  useEffect(() => {
    if (!active || !subPath) return;
    if (subPath === "new") {
      setEditing({});
      onConsumeSubPath?.();
      return;
    }
    if (subPath.startsWith("edit:")) {
      if (!state) return;
      const targetId = subPath.slice("edit:".length);
      const found = state.channels.find((c) => c.id === targetId);
      if (found) {
        setEditing({ channel: found });
      }
      onConsumeSubPath?.();
    }
  }, [active, subPath, state]);

  // 服务端推送渠道或路由变化时重新拉取（涵盖协议、探测结果、地址、类型与快通道开关）。
  const pushSignature = channelPushSignature({
    routeOrder: data.route_order,
    coldStartFastlane: data.cold_start_fastlane,
    channels: data.channels,
  });
  const firstPush = useRef(true);
  const staleWhileHiddenRef = useRef(false);
  const prevActiveRef = useRef(active);
  useEffect(() => {
    if (firstPush.current) {
      firstPush.current = false;
      return;
    }
    if (!active) {
      staleWhileHiddenRef.current = true;
      return;
    }
    void load({ silent: true });
  }, [pushSignature]);

  useEffect(() => {
    if (!prevActiveRef.current && active && staleWhileHiddenRef.current) {
      staleWhileHiddenRef.current = false;
      void load({ silent: true });
    }
    prevActiveRef.current = active;
  }, [active]);

  const health: Record<string, RouteHealth> = { ...(state?.health || {}), ...(data.route_health || {}) };
  const initialNow = Date.now();
  const anyCooldown = Object.values(health).some(
    (h) =>
      h.state === "cooldown" ||
      (typeof h.limit_cooldown_until === "string" && Date.parse(h.limit_cooldown_until) > initialNow),
  );
  const now = useNow(active && anyCooldown);

  const rows = useMemo<RouteRow[]>(() => {
    if (!state) return [];
    const byId = new Map(state.channels.map((c) => [c.id, c]));
    const out: RouteRow[] = state.route_order
      .filter((id) => id === LOCAL_ROUTE_ID || byId.has(id))
      .map((id) => ({ id, inRoute: true, channel: byId.get(id) }));
    const seen = new Set(out.map((r) => r.id));
    for (const c of state.channels) if (!seen.has(c.id)) out.push({ id: c.id, inRoute: false, channel: c });
    if (!seen.has(LOCAL_ROUTE_ID)) out.push({ id: LOCAL_ROUTE_ID, inRoute: false });
    return out;
  }, [state]);

  const localDeployed = Boolean(data.settings.model && data.settings.engine);
  const metrics = useMemo(
    () => computeRouteMetrics(rows, { localDeployed, primaryRoute: data.primary_route }),
    [rows, localDeployed, data.primary_route],
  );

  const commitOrder = async (next: string[], fastlane?: boolean) => {
    const ticket = orderGate.current.next(false);
    let previous: ChannelsResponse | null = null;
    setState((prev) => {
      if (!prev) return prev;
      previous = prev;
      return { ...prev, route_order: next, cold_start_fastlane: fastlane ?? prev.cold_start_fastlane };
    });
    if (!previous) return;
    try {
      await llmApi.setOrder(next, fastlane);
      if (mountedRef.current) feedbackStore.clearBanner("channels");
    } catch (err) {
      if (!mountedRef.current || !ticket.isCurrent()) return;
      if (previous) setState(previous);
      feedbackStore.setBanner("channels", {
        tone: "error",
        message: `${en ? "Could not save the order" : "顺序没有保存"}：${resolveError(err, lang).message}`,
      });
    }
  };

  const orderIds = () => rows.filter((r) => r.inRoute).map((r) => r.id);

  const move = (id: string, delta: number) => {
    const ids = orderIds();
    const i = ids.indexOf(id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    const dir = delta < 0 ? "up" : "down";
    const fallbackDir = delta < 0 ? "down" : "up";
    void commitOrder(ids).then(() => {
      requestAnimationFrame(() => {
        const preferred = listRef.current?.querySelector<HTMLButtonElement>(
          `[data-row="${id}"] [data-move="${dir}"]:not(:disabled)`,
        );
        const fallback = listRef.current?.querySelector<HTMLButtonElement>(
          `[data-row="${id}"] [data-move="${fallbackDir}"]:not(:disabled)`,
        );
        (preferred || fallback)?.focus();
      });
    });
  };

  const dropOn = (targetId: string, pos: "before" | "after") => {
    if (!dragId || dragId === targetId) return;
    const ids = orderIds().filter((x) => x !== dragId);
    let at = ids.indexOf(targetId);
    if (at < 0) return;
    if (pos === "after") at += 1;
    ids.splice(at, 0, dragId);
    void commitOrder(ids);
  };

  const toggleRoute = async (row: RouteRow, on: boolean) => {
    if (row.id === LOCAL_ROUTE_ID) {
      const ids = orderIds();
      await commitOrder(
        on ? [LOCAL_ROUTE_ID, ...ids.filter((x) => x !== LOCAL_ROUTE_ID)] : ids.filter((x) => x !== LOCAL_ROUTE_ID),
      );
      return;
    }
    const ch = row.channel!;
    const ticket = orderGate.current.next(false);
    setState((s) => (s ? { ...s, channels: s.channels.map((c) => (c.id === ch.id ? { ...c, enabled: on } : c)) } : s));
    try {
      await llmApi.saveChannel({
        id: ch.id,
        label: ch.label,
        kind: ch.kind,
        protocol: ch.protocol || "auto",
        base_url: ch.base_url,
        model: ch.model || "",
        enabled: on,
        params: ch.params,
      });
      if (!row.inRoute && on) await commitOrder([...orderIds(), ch.id]);
      if (mountedRef.current) {
        setRowFeedback((m) => {
          const next = { ...m };
          delete next[ch.id];
          return next;
        });
        await load();
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (ticket.isCurrent()) {
        setState((s) =>
          s ? { ...s, channels: s.channels.map((c) => (c.id === ch.id ? { ...c, enabled: !on } : c)) } : s,
        );
      }
      const msg = resolveError(err, lang).message;
      setRowFeedback((m) => ({
        ...m,
        [ch.id]: {
          tone: "error",
          text: `${formatChannelModelLabel(ch.label, ch.model, en, ch.kind)}：${msg}`,
          at: Date.now(),
        },
      }));
    }
  };

  const syncTestFeedback = (ch: Pick<ChannelView, "id" | "label" | "model" | "kind">, outcome: TestOutcome) => {
    const fb = buildTestRowFeedback(ch, outcome, lang);
    setRowFeedback((m) => ({
      ...m,
      [ch.id]: fb,
    }));
  };

  const runTest = async (ch: ChannelView) => {
    const target = formatChannelModelLabel(ch.label, ch.model, en, ch.kind);
    setTestingIds((m) => ({ ...m, [ch.id]: true }));
    const started = Date.now();
    try {
      const res = await llmApi.testChannel(ch.id, ch.model || undefined);
      if (!mountedRef.current) return;
      const outcome: TestOutcome = { ...res, at: Date.now(), model: ch.model };
      setTests((t) => ({ ...t, [ch.id]: outcome }));
      syncTestFeedback(ch, outcome);
      if (res.channel) {
        setState((s) =>
          s ? { ...s, channels: s.channels.map((c) => (c.id === ch.id ? res.channel! : c)) } : s,
        );
      }
      if (res.ok) {
        toast(
          `${target}：${en ? "Works" : "可用"} · ${res.latency_ms} ms${res.sample ? ` ·「${res.sample}」` : ""}`,
          "success",
          { dedupeKey: `channel:test:${ch.id}` },
        );
      }
      await load();
    } catch (err) {
      if (!mountedRef.current) return;
      const code = err instanceof ApiError ? err.message : "operation_failed";
      const detail = err instanceof ApiError ? err.raw : undefined;
      const outcome: TestOutcome = {
        ok: false,
        latency_ms: Date.now() - started,
        at: Date.now(),
        model: ch.model,
        error: code,
        detail,
      };
      setTests((t) => ({ ...t, [ch.id]: outcome }));
      syncTestFeedback(ch, outcome);
    } finally {
      if (mountedRef.current) {
        setTestingIds((m) => {
          const next = { ...m };
          delete next[ch.id];
          return next;
        });
      }
    }
  };

  const fetchModels = async (ch: ChannelView) => {
    const target = formatChannelModelLabel(ch.label, ch.model, en, ch.kind);
    setFetchingIds((m) => ({ ...m, [ch.id]: true }));
    try {
      const res = await llmApi.fetchModels(ch.id);
      if (!mountedRef.current) return;
      const n = (res.channel?.models?.items || res.models?.items || []).length;
      setRowFeedback((m) => {
        const next = { ...m };
        delete next[ch.id];
        return next;
      });
      toast(`${ch.label}：${en ? `${n} models fetched` : `拉取到 ${n} 个模型`}`, "success", {
        dedupeKey: `channel:models:${ch.id}`,
      });
      await load();
    } catch (err) {
      if (!mountedRef.current) return;
      const code = err instanceof ApiError ? err.message : undefined;
      const detail = err instanceof ApiError ? err.raw : undefined;
      const msg = probeErrorMessage(code, lang, detail);
      setRowFeedback((m) => ({
        ...m,
        [ch.id]: {
          tone: classifyChannelErrorTone(code),
          text: `${target}：${msg}`,
          detail: normalizeErrorDetail(detail) || msg,
          at: Date.now(),
        },
      }));
    } finally {
      if (mountedRef.current) {
        setFetchingIds((m) => {
          const next = { ...m };
          delete next[ch.id];
          return next;
        });
      }
    }
  };

  const remove = async (ch: ChannelView) => {
    const ok = await confirmAction({
      title: en ? `Delete ${ch.label}?` : `删除「${ch.label}」？`,
      message: en
        ? "The channel and its saved key are removed. Cached translations from it stay until the cache is cleared."
        : "渠道和保存的 Key 会一起删除。它留下的缓存译文会保留，直到你清理缓存。",
      danger: true,
      confirmLabel: en ? "Delete" : "删除",
      lang,
    });
    if (!ok) return;
    try {
      await llmApi.deleteChannel(ch.id);
      if (!mountedRef.current) return;
      setTests((t) => {
        const next = { ...t };
        delete next[ch.id];
        return next;
      });
      setRowFeedback((m) => {
        const next = { ...m };
        delete next[ch.id];
        return next;
      });
      await load();
      toast(en ? `${ch.label} deleted.` : `已删除「${ch.label}」。`, "success", {
        dedupeKey: `channel:delete:${ch.id}`,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      feedbackStore.setBanner("channels", {
        tone: "error",
        message: `${ch.label}：${resolveError(err, lang).message}`,
      });
    }
  };

  const channelCount = state?.channels.length || 0;

  // 最近一次测试降为灰色辅助信息，悬停显示「渠道 · 模型」和完整人话原因。
  const renderLastTest = (ch: ChannelView, t: LastTestSummary | null) => {
    if (!t) return <span class="rt-latency">{en ? "No test yet" : "未测试"}</span>;
    const when = Number.isFinite(t.at) ? relativeTime(new Date(t.at).toISOString(), en, now) : "";
    const latency = t.ok && typeof t.latency === "number" && t.latency > 0 ? `${Math.round(t.latency)} ms` : "";
    const target = formatChannelModelLabel(ch.label, t.model ?? ch.model, en, ch.kind);
    const title = [
      target,
      t.ok ? (en ? "Last test passed" : "最近一次测试通过") : en ? "Last test did not pass" : "最近一次测试未通过",
      Number.isFinite(t.at) ? new Date(t.at).toLocaleString(en ? "en-US" : "zh-CN") : "",
      !t.ok && t.error ? probeErrorMessage(t.error, lang, t.detail) : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <span class="rt-latency" title={title}>
        {t.ok ? (
          latency ? (
            <>
              <strong>{latency}</strong>
              {when ? ` · ${when}` : ""}
            </>
          ) : (
            when || (en ? "Passed" : "通过")
          )
        ) : (
          <span>
            {en ? "Last test" : "上次测试"}
            {when ? ` · ${when}` : ""}
          </span>
        )}
      </span>
    );
  };

  const renderRow = (row: RouteRow, index: number, inRouteLen: number) => {
    const isLocal = row.id === LOCAL_ROUTE_ID;
    const ch = row.channel;
    const h = health[row.id];
    const lastTest = ch ? pickLastTest(ch, tests[row.id]) : null;
    const local = isLocal
      ? deriveLocalStatus({
          hasModel: Boolean(data.settings.model),
          hasEngine: Boolean(data.settings.engine),
          autoStart: Boolean(data.settings.auto_start),
          state: data.status.state,
          stateLabel: formatRuntimeState(locale, data.status.state),
          error: data.status.error,
          health: h,
          backend: data.status.backend || data.selected_backend,
          standby: row.inRoute
            ? isLocalStandby({
                rows,
                health,
                localDeployed,
                localState: data.status.state,
                primaryRoute: data.primary_route,
              })
            : false,
          now,
          en,
        })
      : undefined;
    const status =
      local ??
      deriveChannelStatus({
        channel: ch!,
        inRoute: row.inRoute,
        health: h,
        lastTest,
        now,
        en,
      });
    const proto = ch ? effectiveProtocol(ch) : undefined;
    const name = isLocal ? (en ? "Local model" : "本地模型") : ch!.label || hostOf(ch!.base_url);
    const enabled = isLocal ? row.inRoute : Boolean(ch!.enabled && row.inRoute);
    const isEditingRow = Boolean(!isLocal && editing?.channel?.id === row.id);
    const fb = !isLocal ? rowFeedback[row.id] : undefined;
    const subError =
      !isLocal && (h?.state === "failed" || h?.state === "cooldown" || h?.state === "half_open") && h.last_error
        ? probeErrorMessage(h.last_error, lang, h.last_error_detail)
        : "";
    const fbError = fb && fb.tone !== "ok" ? fb.text : "";
    const sub = local ? local.sub : fbError || subError || hostOf(ch!.base_url);
    const concurrencyLine = !isLocal
      ? formatConcurrencyLine(h, en, { enabled, kind: ch!.kind, now })
      : "";
    const humanHealthDetail = normalizeErrorDetail(h?.last_error_detail);
    const subTitle = [sub, local?.detail || fb?.detail || humanHealthDetail].filter(Boolean).join(" · ");
    const subTone: "error" | "warn" | undefined = isLocal
      ? undefined
      : fbError
        ? (fb!.tone as "error" | "warn")
        : h?.state === "failed" && h.last_error
          ? "error"
          : (h?.state === "cooldown" || h?.state === "half_open") && h.last_error
            ? "warn"
            : undefined;

    return (
      <li
        key={row.id}
        data-row={row.id}
        data-first={row.id === metrics.firstEnabledId ? "" : undefined}
        class="rt-row"
        data-disabled={enabled ? undefined : ""}
        data-dragging={dragId === row.id ? "" : undefined}
        data-drop={drop?.id === row.id ? drop.pos : undefined}
        draggable={row.inRoute && armedId === row.id}
        onDragStart={(e) => {
          setDragId(row.id);
          e.dataTransfer?.setData("text/plain", row.id);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        }}
        onDragEnd={() => {
          setDragId(null);
          setArmedId(null);
          setDrop(null);
        }}
        onDragOver={(e) => {
          if (!dragId || !row.inRoute || dragId === row.id) return;
          e.preventDefault();
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          const pos = e.clientY < r.top + r.height / 2 ? "before" : "after";
          if (drop?.id !== row.id || drop.pos !== pos) setDrop({ id: row.id, pos });
        }}
        onDragLeave={(e) => {
          if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) {
            setDrop((d) => (d?.id === row.id ? null : d));
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (drop) dropOn(drop.id, drop.pos);
          setDrop(null);
        }}
      >
        <span
          class="rt-grip"
          aria-hidden="true"
          style={row.inRoute ? undefined : { visibility: "hidden" }}
          onPointerDown={() => setArmedId(row.id)}
          onPointerUp={() => setArmedId(null)}
          title={en ? "Drag to reorder" : "拖动调整顺序"}
        >
          <IconGrip size={16} />
        </span>
        <span
          class="rt-order"
          aria-label={
            metrics.orderLabels[row.id] && metrics.orderLabels[row.id] !== "–"
              ? en
                ? `Position ${metrics.orderLabels[row.id]}`
                : `第 ${metrics.orderLabels[row.id]} 位`
              : undefined
          }
          aria-hidden={metrics.orderLabels[row.id] === "–" ? "true" : undefined}
        >
          {metrics.orderLabels[row.id] ?? "–"}
        </span>
        <div class="rt-main">
          <div class="rt-title">
            <span class="rt-name" title={name}>
              {name}
            </span>
            <span class="rt-tags">
              <Tag>{isLocal ? "local" : ch!.kind === "deepl" ? "DeepL" : en ? "LLM" : "大模型"}</Tag>
              {proto?.protocol && proto.protocol !== "deepl" ? (
                <Tag
                  tone={proto.detected ? "accent" : undefined}
                  title={proto.detected ? (en ? "Auto-detected" : "自动探测") : undefined}
                >
                  {protocolLabel(proto.protocol)}
                </Tag>
              ) : ch?.kind === "llm" && ch.protocol === "auto" ? (
                <Tag
                  title={
                    en
                      ? "Not probed yet. The protocol will be remembered after the first successful request."
                      : "还没探测成功，第一次请求成功后会记住协议"
                  }
                >
                  auto
                </Tag>
              ) : null}
            </span>
          </div>
          <StatusDot tone={status.tone} title={fb?.detail || status.detail}>
            {status.text}
          </StatusDot>
        </div>
        <div class="rt-model">
          <span class="rt-model-name" title={isLocal ? data.settings.model : ch!.model}>
            {isLocal ? data.settings.model || (en ? "No model" : "未选模型") : ch!.kind === "deepl" ? "DeepL API" : ch!.model}
          </span>
          <span
            class="rt-sub"
            title={subTitle}
            style={
              subTone === "error"
                ? { color: "var(--color-danger)" }
                : subTone === "warn"
                  ? { color: "var(--color-warning)" }
                  : undefined
            }
          >
            {sub}
          </span>
          {concurrencyLine ? <span class="rt-sub rt-concurrency">{concurrencyLine}</span> : null}
        </div>
        {isLocal ? (
          <span class="rt-latency" />
        ) : testingIds[row.id] ? (
          <span class="rt-latency">{en ? "Testing…" : "测试中…"}</span>
        ) : (
          renderLastTest(ch!, lastTest)
        )}
        <span class="rt-switch">
          {row.inRoute ? (
            <span class="rt-move">
              <IconButton
                label={en ? `Move ${name} up` : `上移${name}`}
                icon={<IconArrowUp size={14} />}
                data-move="up"
                disabled={index === 0}
                onClick={() => move(row.id, -1)}
              />
              <IconButton
                label={en ? `Move ${name} down` : `下移${name}`}
                icon={<IconArrowDown size={14} />}
                data-move="down"
                disabled={index >= inRouteLen - 1}
                onClick={() => move(row.id, 1)}
              />
            </span>
          ) : null}
          <label class="ui-sr-only" for={`rt-switch-${row.id}`}>
            {en ? `Use ${name}` : `启用${name}`}
          </label>
          <Switch id={`rt-switch-${row.id}`} checked={enabled} onChange={(v) => void toggleRoute(row, v)} />
        </span>
        {isLocal ? (
          <Menu
            label={en ? `More actions for ${name}` : `${name}的更多操作`}
            items={[
              ...(row.inRoute
                ? [
                    {
                      key: "move-up",
                      label: en ? "Move up" : "上移",
                      icon: <IconArrowUp size={14} />,
                      disabled: index === 0,
                      onSelect: () => move(row.id, -1),
                    },
                    {
                      key: "move-down",
                      label: en ? "Move down" : "下移",
                      icon: <IconArrowDown size={14} />,
                      disabled: index >= inRouteLen - 1,
                      onSelect: () => move(row.id, 1),
                    },
                  ]
                : []),
              {
                key: "deployments",
                label: en ? "Manage deployments" : "管理部署",
                icon: <IconEdit size={14} />,
                onSelect: () => onNavigate("local-models", "instances"),
              },
            ]}
          />
        ) : (
          <Menu
            label={en ? `More actions for ${name}` : `${name}的更多操作`}
            items={[
              { key: "edit", label: en ? "Edit" : "编辑", icon: <IconEdit size={14} />, onSelect: () => setEditing({ channel: ch }) },
              {
                key: "test",
                label: isEditingRow
                  ? en
                    ? "Test (editing)"
                    : "测试（正在编辑）"
                  : en
                    ? "Test"
                    : "测试",
                icon: <IconFlask size={14} />,
                disabled: Boolean(testingIds[row.id]) || isEditingRow,
                onSelect: () => void runTest(ch!),
              },
              ...(ch!.kind === "llm"
                ? [
                    {
                      key: "models",
                      label: en ? "Fetch models" : "拉取模型",
                      icon: <IconRefresh size={14} />,
                      disabled: Boolean(fetchingIds[row.id]),
                      onSelect: () => void fetchModels(ch!),
                    },
                  ]
                : []),
              ...(row.inRoute
                ? [
                    {
                      key: "move-up",
                      label: en ? "Move up" : "上移",
                      icon: <IconArrowUp size={14} />,
                      disabled: index === 0,
                      onSelect: () => move(row.id, -1),
                    },
                    {
                      key: "move-down",
                      label: en ? "Move down" : "下移",
                      icon: <IconArrowDown size={14} />,
                      disabled: index >= inRouteLen - 1,
                      onSelect: () => move(row.id, 1),
                    },
                  ]
                : []),
              { key: "delete", label: en ? "Delete" : "删除", icon: <IconTrash size={14} />, danger: true, onSelect: () => void remove(ch!) },
            ]}
          />
        )}
      </li>
    );
  };

  const inRouteLen = rows.filter((r) => r.inRoute).length;

  return (
    <section class="panel mg-section">
      <PageHeader
        title={en ? "Channels" : "渠道"}
        meta={
          state ? <span>{formatRouteSummary(metrics, en)}</span> : null
        }
        description={
          en
            ? "Each paragraph tries these in order. When one is unavailable, the next one takes over."
            : "每段译文按下面的顺序依次尝试，前一个不可用时自动换下一个。"
        }
        actions={
          state && channelCount > 0 ? (
            <Button
              size="sm"
              variant="primary"
              icon={<IconPlus size={14} />}
              onClick={() => setEditing({})}
            >
              {en ? "Add channel" : "添加渠道"}
            </Button>
          ) : null
        }
      />

      <FeedbackBanner scope="channels" lang={lang} />

      {loadError && !state ? (
        <StateBlock
          kind="failed"
          title={en ? "Could not load channels" : "渠道列表加载失败"}
          message={loadError}
          onRetry={() => void load()}
          lang={lang}
        />
      ) : (
        <Section
          title={en ? "Route order" : "路由顺序"}
          description={en ? "Drag rows or use the arrow buttons to reorder." : "拖动行，或用上移、下移按钮调整顺序。"}
          flush
        >
          {!state ? (
            <Skeleton rows={3} height={60} label={en ? "Loading channels" : "正在加载渠道"} />
          ) : (
            <>
              <ol class="rt-list" ref={listRef} aria-label={en ? "Route order" : "路由顺序"}>
                {rows.map((row, i) => renderRow(row, i, inRouteLen))}
              </ol>
              {!channelCount ? (
                <div style={{ borderTop: "1px solid var(--color-border)" }}>
                  <EmptyState
                    compact
                    icon={<IconRoute size={20} />}
                    title={en ? "No cloud channels yet" : "还没有云端渠道"}
                    action={
                      <Button size="sm" variant="primary" icon={<IconPlus size={14} />} onClick={() => setEditing({})}>
                        {en ? "Add channel" : "添加渠道"}
                      </Button>
                    }
                  >
                    {en
                      ? "Add a cloud model or DeepL as a fallback, so pages still translate while the local model is starting or busy."
                      : "加一个云端模型或 DeepL 作为后备，本地模型启动中或忙不过来时页面照样能翻译。"}
                  </EmptyState>
                </div>
              ) : null}
              <div class="rt-foot">
                <div class="rt-foot-text">
                  <div class="rt-foot-title-row">
                    <label class="rt-foot-title" for="rt-fastlane">
                      {en ? "Cold-start fast lane" : "冷启动快通道"}
                    </label>
                    {!metrics.fastlaneEffective ? <Tag>{en ? "Inactive" : "未生效"}</Tag> : null}
                  </div>
                  <div class="rt-foot-desc" id="rt-fastlane-desc">
                    {metrics.fastlaneEffective
                      ? en
                        ? "While the local model is starting, paragraphs on screen go to the next available channel first, so you are not left waiting."
                        : "本地模型还在启动时，屏幕上看得到的段落先交给下一个可用渠道，不用干等。"
                      : coldStartBlockReason({
                          localDeployed,
                          localFirst: metrics.localFirst,
                          hasAvailableCloud: metrics.hasAvailableCloud,
                          en,
                        })}
                  </div>
                </div>
                <Switch
                  id="rt-fastlane"
                  aria-describedby="rt-fastlane-desc"
                  checked={Boolean(state.cold_start_fastlane)}
                  disabled={!metrics.fastlaneEffective}
                  onChange={(v) => void commitOrder(orderIds(), v)}
                />
              </div>
            </>
          )}
        </Section>
      )}

      {state ? (
        <div class="rt-legend">
          <StatusDot tone="ok">{en ? "Ready" : "正常"}</StatusDot>
          <StatusDot tone="warn">
            {en ? "Cooling down, waiting to retry, or temporary issue" : "冷却中、等待重试或临时故障"}
          </StatusDot>
          <StatusDot tone="error">
            {en ? "Key, access, quota or setup problem — fix and test again" : "Key、权限、额度或配置有问题，改好后重新测试"}
          </StatusDot>
          <StatusDot tone="off">{en ? "Skipped" : "跳过"}</StatusDot>
        </div>
      ) : null}

      <ChannelEditor
        open={Boolean(editing)}
        hidden={!active}
        channel={editing?.channel}
        en={en}
        lastTest={editing?.channel ? tests[editing.channel.id] : undefined}
        onClose={() => setEditing(null)}
        onSaved={(saved, savedTest) => {
          setState((s) => {
            if (!s) return s;
            const exists = s.channels.some((c) => c.id === saved.id);
            const nextChannels = exists
              ? s.channels.map((c) => (c.id === saved.id ? saved : c))
              : [...s.channels, saved];
            const nextOrder = s.route_order.includes(saved.id)
              ? s.route_order
              : [...s.route_order, saved.id];
            return { ...s, channels: nextChannels, route_order: nextOrder };
          });
          if (savedTest) {
            setTests((prev) =>
              applySavedChannelTest({ tests: prev, rowFeedback: {} }, saved, savedTest, lang).tests,
            );
            setRowFeedback((prev) =>
              applySavedChannelTest({ tests: {}, rowFeedback: prev }, saved, savedTest, lang).rowFeedback,
            );
          }
          void load();
        }}
        onTested={(id, outcome) => {
          setTests((t) => ({ ...t, [id]: outcome }));
          const ch = state?.channels.find((c) => c.id === id);
          if (ch) syncTestFeedback(ch, outcome);
        }}
      />
    </section>
  );
}
