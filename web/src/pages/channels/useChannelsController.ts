// 渠道页数据与操作控制器：拉取、推送同步、排序、启停、行内测试、拉取模型、删除。
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { createRequestGate, feedbackStore, resolveError, toast } from "@shared/design-system";
import { ApiError } from "../../api";
import { llmApi } from "../../llm-api";
import { LOCAL_ROUTE_ID, type ChannelView, type ChannelsResponse, type RouteHealth } from "../../llm-types";
import type { StatusResponse } from "../../types";
import { deriveFaultBannerModel } from "./channel-display";
import {
  applySavedChannelTest,
  buildTestRowFeedback,
  classifyChannelErrorTone,
  formatChannelModelLabel,
  normalizeErrorDetail,
  probeErrorMessage,
  type ChannelRowFeedback,
  type SessionTestOutcome,
} from "./channel-errors";
import type { RouteRow } from "./ChannelRowList";
import {
  channelPushSignature,
  computeRouteMetrics,
  deriveChannelStatus,
  deriveLocalStatus,
  isLocalStandby,
  pickLastTest,
  type ChannelTone,
} from "./channel-route";

function useNow(active: boolean, fast: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), fast ? 1000 : 30_000);
    return () => window.clearInterval(timer);
  }, [active, fast]);
  return now;
}

export function useChannelsController({
  data,
  active,
  en,
  lang,
}: {
  data: StatusResponse;
  active: boolean;
  en: boolean;
  lang: "en" | "zh-CN";
}) {
  const [state, setState] = useState<ChannelsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ChannelView | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [tests, setTests] = useState<Record<string, SessionTestOutcome>>({});
  const [rowFeedback, setRowFeedback] = useState<Record<string, ChannelRowFeedback>>({});
  const [testingIds, setTestingIds] = useState<Record<string, boolean>>({});
  const [fetchingIds, setFetchingIds] = useState<Record<string, boolean>>({});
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
  const now = useNow(active, anyCooldown);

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
    () =>
      computeRouteMetrics(rows, {
        localDeployed,
        primaryRoute: data.primary_route,
        health,
        localState: data.status.state,
      }),
    [rows, localDeployed, data.primary_route, health, data.status.state],
  );
  const statusById = useMemo<Record<string, { tone: ChannelTone }>>(() => {
    const out: Record<string, { tone: ChannelTone }> = {};
    for (const row of rows) {
      const h = health[row.id];
      if (row.id === LOCAL_ROUTE_ID) {
        out[row.id] = deriveLocalStatus({
          hasModel: Boolean(data.settings.model),
          hasEngine: Boolean(data.settings.engine),
          autoStart: Boolean(data.settings.auto_start),
          state: data.status.state,
          stateLabel: "",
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
        });
      } else if (row.channel) {
        out[row.id] = deriveChannelStatus({
          channel: row.channel,
          inRoute: row.inRoute,
          health: h,
          lastTest: pickLastTest(row.channel, tests[row.id]),
          now,
          en,
        });
      }
    }
    return out;
  }, [rows, health, tests, data.settings.model, data.settings.engine, data.settings.auto_start, data.status.state, data.status.error, data.status.backend, data.selected_backend, data.primary_route, localDeployed, now, en]);
  const faultBanner = useMemo(
    () => deriveFaultBannerModel({ rows, health, statusById, localDeployed, now, en }),
    [rows, health, statusById, localDeployed, now, en],
  );

  const commitOrder = async (next: string[]) => {
    const ticket = orderGate.current.next(false);
    let previous: ChannelsResponse | null = null;
    setState((prev) => {
      if (!prev) return prev;
      previous = prev;
      return { ...prev, route_order: next };
    });
    if (!previous) return;
    try {
      await llmApi.setOrder(next);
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
    void commitOrder(ids);
  };

  const dropOn = (dragId: string | null, targetId: string, pos: "before" | "after") => {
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
      if (!localDeployed) return;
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

  const syncTestFeedback = (ch: Pick<ChannelView, "id" | "label" | "model" | "kind">, outcome: SessionTestOutcome) => {
    setRowFeedback((m) => ({ ...m, [ch.id]: buildTestRowFeedback(ch, outcome, lang) }));
  };

  const runTest = async (ch: ChannelView) => {
    const target = formatChannelModelLabel(ch.label, ch.model, en, ch.kind);
    setTestingIds((m) => ({ ...m, [ch.id]: true }));
    const started = Date.now();
    try {
      const res = await llmApi.testChannel(ch.id, ch.model || undefined);
      if (!mountedRef.current) return;
      const outcome: SessionTestOutcome = { ...res, at: Date.now(), model: ch.model };
      setTests((t) => ({ ...t, [ch.id]: outcome }));
      syncTestFeedback(ch, outcome);
      if (res.channel) {
        setState((s) => (s ? { ...s, channels: s.channels.map((c) => (c.id === ch.id ? res.channel! : c)) } : s));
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
      const outcome: SessionTestOutcome = {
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

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    const ch = deleteTarget;
    setDeleting(true);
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
      setDeleteTarget(null);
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
    } finally {
      if (mountedRef.current) setDeleting(false);
    }
  };

  const applySaved = (saved: ChannelView, savedTest?: SessionTestOutcome) => {
    setState((s) => {
      if (!s) return s;
      const exists = s.channels.some((c) => c.id === saved.id);
      const nextChannels = exists
        ? s.channels.map((c) => (c.id === saved.id ? saved : c))
        : [...s.channels, saved];
      const nextOrder = s.route_order.includes(saved.id) ? s.route_order : [...s.route_order, saved.id];
      return { ...s, channels: nextChannels, route_order: nextOrder };
    });
    if (savedTest) {
      setTests((prev) => applySavedChannelTest({ tests: prev, rowFeedback: {} }, saved, savedTest, lang).tests);
      setRowFeedback((prev) =>
        applySavedChannelTest({ tests: {}, rowFeedback: prev }, saved, savedTest, lang).rowFeedback,
      );
    }
    void load();
  };

  const recordTested = (id: string, outcome: SessionTestOutcome) => {
    setTests((t) => ({ ...t, [id]: outcome }));
    const ch = state?.channels.find((c) => c.id === id);
    if (ch) syncTestFeedback(ch, outcome);
  };

  return {
    state,
    loadError,
    rows,
    health,
    localDeployed,
    metrics,
    faultBanner,
    now,
    tests,
    rowFeedback,
    testingIds,
    fetchingIds,
    deleteTarget,
    deleting,
    setDeleteTarget,
    load,
    move,
    dropOn,
    toggleRoute,
    runTest,
    fetchModels,
    confirmDelete,
    applySaved,
    recordTested,
  };
}
