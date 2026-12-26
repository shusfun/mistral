import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { applyTheme, feedbackStore, resolveError, toast } from "@shared/design-system";
import {
  ApiError,
  api,
  consumeUrlExchangeCode,
  initDesktopBridge,
  isDesktopMode,
  nativeCommand,
  onAuthRequired,
} from "../api";
import { normalizeManagerLocale, toUiLang, type ManagerLocale } from "../i18n";
import {
  SSE_CONNECT_TIMEOUT_MS,
  STATUS_FALLBACK_POLL_MS,
  createStatusGenerationGuard,
  createStatusSyncScheduler,
  mergeLiveIntoStatus,
  type StatusSyncScheduler,
} from "../live-data";
import { parseHashRoute } from "../long-task";
import type { UpdateCheckView } from "../pages/SettingsPage";
import type {
  CatalogAsset,
  DeviceInfoResponse,
  LiveSnapshot,
  RouteId,
  StatusResponse,
} from "../types";
import { shouldReloadForServerIdentity, type ServerIdentity } from "../update-check";
import { createOperationNotifier } from "./operation-notices";

export type DeviceDetectState = "detecting" | "ready" | "failed";

export interface StatusSessionRouteHandlers {
  setRouteState: (state: { route: RouteId; subPath: string }) => void;
  navigateHash: (hash: string) => void;
  navigateRoute: (route: RouteId, subPath?: string) => void;
}

export function useStatusSession(routes: StatusSessionRouteHandlers) {
  const [data, setData] = useState<StatusResponse | null>(null);
  const [live, setLive] = useState<LiveSnapshot | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [installedModels, setInstalledModels] = useState<CatalogAsset[]>([]);
  const [deviceInfo, setDeviceInfo] = useState<DeviceInfoResponse | null>(null);
  const [deviceDetectState, setDeviceDetectState] = useState<DeviceDetectState>("detecting");
  const [locale, setLocale] = useState<ManagerLocale>(() =>
    normalizeManagerLocale(navigator.language),
  );

  const [initialLoading, setInitialLoading] = useState(true);
  const [fatalLoadError, setFatalLoadError] = useState<string | null>(null);
  const [authPrompt, setAuthPrompt] = useState<"idle" | "open" | "dismissed">("idle");
  const [managerStopped, setManagerStopped] = useState(false);

  const [trayUpdateCheck, setTrayUpdateCheck] = useState<{
    result?: UpdateCheckView;
    error?: string;
  } | null>(null);
  const [pendingScreenshot, setPendingScreenshot] = useState<{
    src: string;
    trace?: string;
  } | null>(null);

  // M-39: Keep user's optimistic theme preview in App state until settings reload confirms it
  const [themePreview, setThemePreview] = useState<"system" | "light" | "dark" | null>(null);
  const themeOverrideRef = useRef<"system" | "light" | "dark" | null>(null);

  const sseRef = useRef<EventSource | null>(null);
  const desktopReadyRef = useRef(false);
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
    desktopReadyRef.current = false;
    statusGenGuardRef.current.reset();
    setLive(null);
    setSseConnected(false);
    syncSchedulerRef.current?.stop();
  };

  const requestLogin = () => {
    resetRealtimeState();
    setAuthPrompt((current) => (current === "dismissed" ? current : "open"));
  };
  const dismissLogin = useCallback(() => setAuthPrompt("dismissed"), []);

  const stopSession = () => {
    resetRealtimeState();
    setManagerStopped(true);
  };

  const detectDevice = async (options?: { silent?: boolean }) => {
    setDeviceDetectState("detecting");
    try {
      const dev = await api<DeviceInfoResponse>("/api/v1/devices", undefined, {
        silent: options?.silent,
      });
      setDeviceInfo(dev);
      setDeviceDetectState("ready");
    } catch {
      setDeviceDetectState("failed");
    }
  };

  const loadModelsList = async (trace?: string, options?: { silent?: boolean }) => {
    try {
      const res = await api<{ models: CatalogAsset[] }>("/api/v1/models", undefined, {
        trace,
        silent: options?.silent,
      });
      setInstalledModels((res.models || []).filter((m) => m.kind === "model"));
    } catch {
      // non-fatal
    }
  };

  const notifierRef = useRef<ReturnType<typeof createOperationNotifier> | null>(null);
  if (!notifierRef.current) {
    notifierRef.current = createOperationNotifier({
      navigateRoute: (targetRoute) => routesRef.current.navigateRoute(targetRoute),
      reloadModels: () => loadModelsList(undefined, { silent: true }),
      toast: (msg, tone, opts) => toast(msg, tone, opts),
      nativeCommand: (kind, value, trace) => nativeCommand(kind, value, trace),
      isDesktopMode,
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
        ...(payload.extension ? { extension: payload.extension } : {}),
        ...(payload.channels ? { channels: payload.channels } : {}),
        ...(payload.route_order ? { route_order: payload.route_order } : {}),
        ...(payload.primary_route ? { primary_route: payload.primary_route } : {}),
        ...(payload.route_health ? { route_health: payload.route_health } : {}),
        ...(payload.glossary ? { glossary: payload.glossary } : {}),
        ...(typeof payload.cold_start_fastlane === "boolean"
          ? { cold_start_fastlane: payload.cold_start_fastlane }
          : {}),
        ...(typeof payload.cache_fallback_any === "boolean"
          ? { cache_fallback_any: payload.cache_fallback_any }
          : {}),
        ...(payload.extension_version
          ? { extension_version: payload.extension_version }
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

  const loadLiveSnapshot = async () => {
    try {
      const snap = await api<LiveSnapshot>("/api/v1/overview/live", undefined, {
        silent: true,
      });
      if (snap && typeof snap === "object") {
        applyIncomingLivePush(snap);
      }
    } catch {
      // non-fatal: desktop realtime push will deliver updates once available
    }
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

    if (!themeOverrideRef.current) {
      applyTheme(st.settings.theme || "system");
    }
    return st;
  };

  const startLiveStream = () => {
    if (isDesktopMode) {
      sseRef.current?.close();
      sseRef.current = null;
      return;
    }
    sseRef.current?.close();
    const es = new EventSource("/api/v1/events");
    sseRef.current = es;
    syncSchedulerRef.current?.onSseConnecting();
    es.addEventListener("open", () => {
      setSseConnected(true);
      syncSchedulerRef.current?.onSseOpen();
    });
    es.addEventListener("error", () => {
      setSseConnected(false);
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

  // Full initialization (runs on startup AND after Token login — M-04)
  const initializeSession = async () => {
    setInitialLoading(true);
    try {
      const redirectedHash = await consumeUrlExchangeCode().catch(() => null);
      if (redirectedHash) {
        routesRef.current.setRouteState(parseHashRoute(redirectedHash));
      }
      const st = await loadStatus(undefined, { silent: true });
      if (st) {
        await Promise.all([
          loadModelsList(undefined, { silent: true }),
          detectDevice({ silent: true }),
        ]);
        await initDesktopBridge(st.platform, {
          onStatusEvent: (payload) => {
            applyIncomingStatusPush(payload);
          },
          onLiveEvent: (payload) => {
            applyIncomingLivePush(payload);
          },
          onBridgeReady: () => {
            desktopReadyRef.current = true;
            setSseConnected(true);
            syncSchedulerRef.current?.onSseOpen();
            void loadLiveSnapshot();
          },
          onUpdateChecked: (payload) => {
            routesRef.current.setRouteState({ route: "settings", subPath: "" });
            setTrayUpdateCheck({ ...payload });
          },
          onScreenshotCaptured: (payload) => {
            if (payload.image_base64) {
              setPendingScreenshot({ src: payload.image_base64, trace: payload.trace });
              routesRef.current.navigateHash("#translate");
            } else if (payload.error) {
              feedbackStore.reportError("translate", payload.error, toUiLang(st.settings.language));
              routesRef.current.navigateHash("#translate");
            }
          },
        });
        if (isDesktopMode) {
          if (!desktopReadyRef.current) {
            // Re-login after bridge was already initialized once
            desktopReadyRef.current = true;
            setSseConnected(true);
            syncSchedulerRef.current?.onSseOpen();
            void loadLiveSnapshot();
          }
        } else {
          startLiveStream();
        }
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
    if (isDesktopMode) {
      document.documentElement.classList.add("desktop");
    }
    const stopListeningForAuth = onAuthRequired(requestLogin);
    void initializeSession();

    return () => {
      stopListeningForAuth();
      sseRef.current?.close();
    };
  }, []);

  const needsAuth = authPrompt !== "idle";

  useEffect(() => {
    if (initialLoading || needsAuth || managerStopped) return;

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
    if (isDesktopMode) {
      if (desktopReadyRef.current) {
        scheduler.onSseOpen();
      }
    } else if (sseRef.current?.readyState === EventSource.OPEN) {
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
  }, [initialLoading, needsAuth, managerStopped]);

  return {
    data,
    live,
    sseConnected,
    installedModels,
    deviceInfo,
    deviceDetectState,
    locale,
    setLocale,
    initialLoading,
    fatalLoadError,
    authPrompt,
    setAuthPrompt,
    managerStopped,
    setManagerStopped,
    trayUpdateCheck,
    pendingScreenshot,
    setPendingScreenshot,
    themePreview,
    setThemePreview,
    themeOverrideRef,
    loadStatus,
    loadModelsList,
    detectDevice,
    loadLiveSnapshot,
    initializeSession,
    requestLogin,
    dismissLogin,
    stopSession,
  };
}
