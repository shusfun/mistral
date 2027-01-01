import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { applyTheme, resolveError, toast } from "@shared/design-system";
import { ApiError, api, onAuthRequired } from "../api";
import { normalizeManagerLocale, toUiLang, type ManagerLocale } from "../i18n";
import {
  SSE_CONNECT_TIMEOUT_MS,
  STATUS_FALLBACK_POLL_MS,
  createStatusGenerationGuard,
  createStatusSyncScheduler,
  mergeLiveIntoStatus,
  type StatusSyncScheduler,
} from "../live-data";
import type { LiveSnapshot, RouteId, StatusResponse } from "../types";
import { createOperationNotifier } from "./operation-notices";

interface ServerIdentity {
  instance?: string;
  version?: string;
}

function shouldReloadForServerIdentity(prev: ServerIdentity, next: ServerIdentity): boolean {
  const prevInst = (prev.instance || "").trim();
  const nextInst = (next.instance || "").trim();
  if (prevInst && nextInst && prevInst !== nextInst) return true;
  const prevVer = (prev.version || "").trim();
  const nextVer = (next.version || "").trim();
  return Boolean(prevVer && nextVer && prevVer !== nextVer);
}

export interface StatusSessionRouteHandlers {
  navigateRoute: (route: RouteId, subPath?: string) => void;
}

export function useStatusSession(routes: StatusSessionRouteHandlers) {
  const [data, setData] = useState<StatusResponse | null>(null);
  const [live, setLive] = useState<LiveSnapshot | null>(null);
  const [locale, setLocale] = useState<ManagerLocale>(() =>
    normalizeManagerLocale(navigator.language),
  );

  const [initialLoading, setInitialLoading] = useState(true);
  const [fatalLoadError, setFatalLoadError] = useState<string | null>(null);
  const [authPrompt, setAuthPrompt] = useState<"idle" | "open" | "dismissed">("idle");

  const sseRef = useRef<EventSource | null>(null);
  const statusGenGuardRef = useRef(createStatusGenerationGuard());
  const syncSchedulerRef = useRef<StatusSyncScheduler | null>(null);
  const serverIdentityRef = useRef<ServerIdentity | null>(null);
  const reloadingRef = useRef(false);

  const routesRef = useRef(routes);
  routesRef.current = routes;
  const localeRef = useRef(locale);
  localeRef.current = locale;

  const checkServerIdentity = (next: ServerIdentity) => {
    if (reloadingRef.current) return;
    if (!serverIdentityRef.current) {
      if ((next.instance || "").trim() || (next.version || "").trim()) {
        serverIdentityRef.current = {
          instance: (next.instance || "").trim(),
          version: (next.version || "").trim(),
        };
      }
      return;
    }
    if (shouldReloadForServerIdentity(serverIdentityRef.current, next)) {
      reloadingRef.current = true;
      window.location.reload();
      return;
    }
    if (!serverIdentityRef.current.instance && (next.instance || "").trim()) {
      serverIdentityRef.current.instance = (next.instance || "").trim();
    }
    if (!serverIdentityRef.current.version && (next.version || "").trim()) {
      serverIdentityRef.current.version = (next.version || "").trim();
    }
  };

  const resetRealtimeState = () => {
    sseRef.current?.close();
    sseRef.current = null;
    statusGenGuardRef.current.reset();
    setLive(null);
    syncSchedulerRef.current?.stop();
  };

  const requestLogin = () => {
    resetRealtimeState();
    setAuthPrompt((current) => (current === "dismissed" ? current : "open"));
  };
  const dismissLogin = useCallback(() => setAuthPrompt("dismissed"), []);

  const notifierRef = useRef<ReturnType<typeof createOperationNotifier> | null>(null);
  if (!notifierRef.current) {
    notifierRef.current = createOperationNotifier({
      navigateRoute: (targetRoute) => routesRef.current.navigateRoute(targetRoute),
      toast: (msg, tone, opts) => toast(msg, tone, opts),
      isHidden: () => document.hidden,
    });
  }

  const handleIncomingOperations = (
    ops: StatusResponse["operations"],
    loc: ManagerLocale,
  ) => {
    notifierRef.current?.(ops, loc);
  };

  const applyIncomingStatusPush = (payload: Partial<StatusResponse>) => {
    if (!payload || typeof payload !== "object") return;
    checkServerIdentity({ instance: payload.instance, version: payload.version });
    statusGenGuardRef.current.recordPush({
      primary_route: payload.primary_route,
      route_health: payload.route_health,
    });
    setData((prev) => {
      if (!prev) return prev;
      const loc = prev.settings.language
        ? normalizeManagerLocale(prev.settings.language)
        : localeRef.current;
      if (Array.isArray(payload.operations)) {
        handleIncomingOperations(payload.operations, loc);
      }
      return {
        ...prev,
        ...(payload.status ? { status: payload.status } : {}),
        ...(Array.isArray(payload.operations) ? { operations: payload.operations } : {}),
        ...(payload.deployments ? { deployments: payload.deployments } : {}),
        ...(payload.ocr ? { ocr: payload.ocr } : {}),
        ...(payload.channels ? { channels: payload.channels } : {}),
        ...(payload.route_order ? { route_order: payload.route_order } : {}),
        ...(payload.primary_route ? { primary_route: payload.primary_route } : {}),
        ...(payload.route_health ? { route_health: payload.route_health } : {}),
        ...(typeof payload.cold_start_fastlane === "boolean"
          ? { cold_start_fastlane: payload.cold_start_fastlane }
          : {}),
        ...(typeof payload.cache_fallback_any === "boolean"
          ? { cache_fallback_any: payload.cache_fallback_any }
          : {}),
      };
    });
  };

  const applyIncomingLivePush = (payload: LiveSnapshot) => {
    if (!payload || typeof payload !== "object") return;
    statusGenGuardRef.current.recordPush({
      primary_route: payload.primary_route,
      route_health: payload.route_health,
    });
    setLive(payload);
    setData((prev) => mergeLiveIntoStatus(prev, payload));
  };

  const loadStatus = async (
    trace?: string,
    options?: { silent?: boolean },
  ): Promise<StatusResponse | null> => {
    const fetchGen = statusGenGuardRef.current.beginFetch();
    const raw = await api<StatusResponse>("/api/v1/status", undefined, {
      suppressAuthTrigger: true,
      trace,
      silent: options?.silent,
    });
    const st = statusGenGuardRef.current.mergeFetched(fetchGen, raw);
    checkServerIdentity({ instance: st.instance, version: st.version });
    setData(st);
    setFatalLoadError(null);

    if (st.settings.language) {
      const nextLoc = normalizeManagerLocale(st.settings.language);
      setLocale(nextLoc);
      document.documentElement.lang = nextLoc;
      handleIncomingOperations(st.operations || [], nextLoc);
    } else {
      handleIncomingOperations(st.operations || [], localeRef.current);
    }

    applyTheme(st.settings.theme || "system");
    return st;
  };

  const startLiveStream = () => {
    sseRef.current?.close();
    const es = new EventSource("/api/v1/events");
    sseRef.current = es;
    syncSchedulerRef.current?.onSseConnecting();
    es.addEventListener("open", () => {
      syncSchedulerRef.current?.onSseOpen();
    });
    es.addEventListener("error", () => {
      syncSchedulerRef.current?.onSseError();
    });
    es.addEventListener("status", (ev: MessageEvent) => {
      try {
        const payload = JSON.parse(ev.data) as Partial<StatusResponse>;
        applyIncomingStatusPush(payload);
      } catch {
        // ignore malformed SSE frame
      }
    });
    es.addEventListener("live", (ev: MessageEvent) => {
      try {
        const payload = JSON.parse(ev.data) as LiveSnapshot;
        applyIncomingLivePush(payload);
      } catch {
        // ignore malformed live SSE frame
      }
    });
  };

  const initializeSession = async () => {
    setInitialLoading(true);
    try {
      const st = await loadStatus(undefined, { silent: true });
      if (st) {
        startLiveStream();
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        requestLogin();
      } else {
        setFatalLoadError(resolveError(err, toUiLang(localeRef.current)).message);
      }
    } finally {
      setInitialLoading(false);
    }
  };

  useEffect(() => {
    const stopListeningForAuth = onAuthRequired(requestLogin);
    void initializeSession();

    return () => {
      stopListeningForAuth();
      sseRef.current?.close();
    };
  }, []);

  const needsAuth = authPrompt !== "idle";

  useEffect(() => {
    if (initialLoading || needsAuth) return;

    let active = true;
    const scheduler = createStatusSyncScheduler({
      fallbackIntervalMs: STATUS_FALLBACK_POLL_MS,
      connectTimeoutMs: SSE_CONNECT_TIMEOUT_MS,
      isHidden: () => document.hidden,
      onRefresh: () => {
        void loadStatus(undefined, { silent: true }).catch((err) => {
          if (active && err instanceof ApiError && err.status === 401) {
            requestLogin();
          }
        });
      },
    });
    syncSchedulerRef.current = scheduler;
    scheduler.start();
    if (sseRef.current?.readyState === EventSource.OPEN) {
      scheduler.onSseOpen();
    } else if (sseRef.current?.readyState === EventSource.CLOSED) {
      scheduler.onSseError();
    } else if (sseRef.current?.readyState === EventSource.CONNECTING) {
      scheduler.onSseConnecting();
    }

    const onVisibility = () => {
      scheduler.onVisibilityChange(document.hidden);
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibility);
      scheduler.stop();
      if (syncSchedulerRef.current === scheduler) {
        syncSchedulerRef.current = null;
      }
    };
  }, [initialLoading, needsAuth]);

  return {
    data,
    live,
    locale,
    initialLoading,
    fatalLoadError,
    authPrompt,
    setAuthPrompt,
    loadStatus,
    initializeSession,
    dismissLogin,
  };
}
