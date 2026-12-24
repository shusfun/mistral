import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Badge,
  Button,
  ConfirmHost,
  IconBox,
  IconChevronDown,
  IconClose,
  IconDatabase,
  IconCpu,
  IconLayoutGrid,
  IconListChecks,
  IconServer,
  IconSettings,
  IconTerminal,
  IconTranslate,
  StateBlock,
  ToastViewport,
  applyTheme,
  feedbackStore,
  resolveError,
  toast,
} from "@shared/design-system";
import {
  ApiError,
  api,
  consumeUrlExchangeCode,
  initDesktopBridge,
  isDesktopMode,
  nativeCommand,
  onAuthRequired,
} from "./api";
import { Brand } from "./components/Brand";
import { LanguageModal, LoginModal } from "./components/Modals";
import { Titlebar } from "./components/Titlebar";
import {
  normalizeManagerLocale,
  t,
  toUiLang,
  type ManagerLocale,
} from "./i18n";
import {
  VALID_ROUTE_IDS,
  routeForOperation,
} from "./long-task";
import { LiveSnapshotContext } from "./live-context";
import {
  SSE_CONNECT_TIMEOUT_MS,
  STATUS_FALLBACK_POLL_MS,
  createStatusGenerationGuard,
  createStatusSyncScheduler,
  mergeLiveIntoStatus,
  type StatusSyncScheduler,
} from "./live-data";
import { formatCurateSkipReason } from "./glossary-view";
import {
  formatOperationCompletedText,
  formatOperationKind,
  isGlossaryCurateSkippedStep,
} from "./operation-labels";
import { shouldReloadForServerIdentity, type ServerIdentity } from "./update-check";
import { ActivityPage } from "./pages/ActivityPage";
import { ConnectionPage } from "./pages/ConnectionPage";
import { DeploymentsPage } from "./pages/DeploymentsPage";
import { DevicePage } from "./pages/DevicePage";
import { ModelsPage } from "./pages/ModelsPage";
import { OverviewPage } from "./pages/OverviewPage";
import { SettingsPage, type UpdateCheckView } from "./pages/SettingsPage";
import { TranslatePage } from "./pages/TranslatePage";
import { ChannelsPage } from "./pages/ChannelsPage";
import { CachePage } from "./pages/CachePage";
import { PairingDialog } from "./components/PairingDialog";
import { computeNavBadges, type NavBadgeTone } from "./nav-badges";
import { IconRoute } from "./ui/icons";
import { Menu } from "./ui/overlays";
import { StatusDot } from "./ui/primitives";
import type {
  CatalogAsset,
  DeviceInfoResponse,
  LiveSnapshot,
  OperationItem,
  RouteId,
  StatusResponse,
} from "./types";

const VALID_ROUTES = VALID_ROUTE_IDS;

const GLOBAL_BANNER_SCOPES = ["lang-modal", "login-modal", "pairing-dialog"] as const;
const ROUTE_BANNER_SCOPES: Record<RouteId, readonly string[]> = {
  overview: ["overview"],
  translate: ["translate"],
  instances: ["deployments", "dep-editor"],
  models: ["models"],
  channels: ["channels"],
  cache: ["cache"],
  device: ["device"],
  connection: ["connection"],
  activity: ["activity"],
  updates: [
    "updates",
    "updates-check",
    "updates-translate",
    "updates-prefs",
    "updates-storage",
    "updates-danger",
  ],
};

function parseHashRoute(hash: string): { route: RouteId; subPath: string } {
  const cleaned = hash.replace(/^#/, "").split("?")[0].trim();
  if (!cleaned || cleaned.startsWith("exchange=")) {
    return { route: "overview", subPath: "" };
  }
  const [first, ...rest] = cleaned.split("/");
  const route = VALID_ROUTES.has(first as RouteId)
    ? (first as RouteId)
    : "overview";
  return {
    route,
    subPath: rest.length > 0 ? decodeURIComponent(rest.join("/")) : "",
  };
}

export function App() {
  const [routeState, setRouteState] = useState(() =>
    parseHashRoute(window.location.hash),
  );
  const [data, setData] = useState<StatusResponse | null>(null);
  const [live, setLive] = useState<LiveSnapshot | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [installedModels, setInstalledModels] = useState<CatalogAsset[]>([]);
  const [deviceInfo, setDeviceInfo] = useState<DeviceInfoResponse | null>(null);
  const [locale, setLocale] = useState<ManagerLocale>(() =>
    normalizeManagerLocale(navigator.language),
  );

  const [initialLoading, setInitialLoading] = useState(true);
  const [fatalLoadError, setFatalLoadError] = useState<string | null>(null);
  const [authPrompt, setAuthPrompt] = useState<"idle" | "open" | "dismissed">(
    "idle",
  );
  const [managerStopped, setManagerStopped] = useState(false);

  const [trayUpdateCheck, setTrayUpdateCheck] = useState<{
    result?: UpdateCheckView;
    error?: string;
  } | null>(null);
  const [pendingScreenshot, setPendingScreenshot] = useState<{ src: string; trace?: string } | null>(
    null,
  );
  const [pairingNotice, setPairingNotice] = useState<{
    requestId: string;
    name: string;
    code: string;
    mode: "deferred" | "dismissed";
  } | null>(null);
  const [isTopNav, setIsTopNav] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 900px)").matches : false,
  );
  const [visibleNavCount, setVisibleNavCount] = useState<number>(99);
  const measureNavRef = useRef<HTMLDivElement | null>(null);

  // M-39: Keep user's optimistic theme preview in App state until settings reload confirms it
  const [themePreview, setThemePreview] = useState<"system" | "light" | "dark" | null>(null);
  const themeOverrideRef = useRef<"system" | "light" | "dark" | null>(null);
  const [visitedRoutes, setVisitedRoutes] = useState<Set<RouteId>>(
    () => new Set([routeState.route]),
  );
  const sseRef = useRef<EventSource | null>(null);
  const desktopReadyRef = useRef(false);
  const statusGenGuardRef = useRef(createStatusGenerationGuard());
  const syncSchedulerRef = useRef<StatusSyncScheduler | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const seenCompletedOpsRef = useRef<Set<string> | null>(null);
  const prevRouteRef = useRef<RouteId>(routeState.route);
  const serverIdentityRef = useRef<ServerIdentity | null>(null);
  const reloadingRef = useRef(false);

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

  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const loginOpen = authPrompt === "open";
  const needsAuth = authPrompt !== "idle";

  const requestLogin = () => {
    sseRef.current?.close();
    sseRef.current = null;
    desktopReadyRef.current = false;
    statusGenGuardRef.current.reset();
    setLive(null);
    setSseConnected(false);
    syncSchedulerRef.current?.stop();
    setAuthPrompt((current) => (current === "dismissed" ? current : "open"));
  };
  const dismissLogin = useCallback(() => setAuthPrompt("dismissed"), []);
  const reopenLoginRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (authPrompt === "dismissed") reopenLoginRef.current?.focus();
  }, [authPrompt]);

  useEffect(() => {
    if (prevRouteRef.current !== routeState.route) {
      prevRouteRef.current = routeState.route;
      feedbackStore.clearBannersExcept([
        ...GLOBAL_BANNER_SCOPES,
        ...ROUTE_BANNER_SCOPES[routeState.route],
      ]);
    }
    setVisitedRoutes((prev) => {
      if (prev.has(routeState.route)) return prev;
      const next = new Set(prev);
      next.add(routeState.route);
      return next;
    });
    const activeBtn = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    activeBtn?.scrollIntoView({ behavior: "auto", block: "nearest", inline: "nearest" });
  }, [routeState.route]);

  const navigateHash = (hash: string) => {
    window.location.hash = hash;
    setRouteState(parseHashRoute(hash));
  };

  const replaceHash = (hash: string) => {
    window.history.replaceState(null, "", hash);
    setRouteState(parseHashRoute(hash));
  };

  const navigateRoute = (route: RouteId, subPath?: string) => {
    navigateHash(subPath ? `#${route}/${encodeURIComponent(subPath)}` : `#${route}`);
  };

  const detectDevice = async (options?: { silent?: boolean }) => {
    try {
      const dev = await api<DeviceInfoResponse>("/api/v1/devices", undefined, {
        silent: options?.silent,
      });
      setDeviceInfo(dev);
    } catch {
      // non-fatal
    }
  };

  const loadModelsList = async (trace?: string, options?: { silent?: boolean }) => {
    try {
      const res = await api<{ models: CatalogAsset[] }>("/api/v1/models", undefined, {
        trace,
        silent: options?.silent,
      });
      setInstalledModels(
        (res.models || []).filter((m) => m.kind === "model"),
      );
    } catch {
      // non-fatal
    }
  };

  const handleIncomingOperations = (
    ops: OperationItem[],
    loc: ManagerLocale,
  ) => {
    if (!seenCompletedOpsRef.current) {
      seenCompletedOpsRef.current = new Set(
        ops
          .filter((o) => o.state !== "running")
          .map((o) => `${o.id}:${o.state}`),
      );
      return;
    }
    for (const op of ops) {
      if (op.state === "running") continue;
      const key = `${op.id}:${op.state}`;
      if (seenCompletedOpsRef.current.has(key)) continue;
      seenCompletedOpsRef.current.add(key);

      if (op.state === "success") {
        if (op.kind === "update" && op.step === "already_current") {
          continue;
        }
        const targetRoute = routeForOperation(op);
        const toastOpts = {
          dedupeKey: `op:${op.id}:${op.state}`,
          actionLabel: loc === "en-US" ? "Open" : "查看",
          onAction: () => navigateRoute(targetRoute),
        };
        if (op.kind === "glossary_curate" && isGlossaryCurateSkippedStep(op.step)) {
          const skipMsg = op.detail || formatCurateSkipReason(op.step, loc === "en-US");
          if (isDesktopMode || !document.hidden) {
            toast(skipMsg, "info", toastOpts);
          }
          continue;
        }
        const lang = toUiLang(loc);
        const kindLabel = formatOperationKind(op.kind, lang);
        const completed = formatOperationCompletedText(kindLabel, lang);
        const msg = op.asset_id
          ? loc === "en-US"
            ? `${completed.slice(0, -1)}: ${op.asset_id}.`
            : `${completed.slice(0, -1)}：${op.asset_id}。`
          : completed;
        if (isDesktopMode) {
          void nativeCommand("task-notification", op.id, op.trace_id)
            .then((sent) => {
              if (!sent) toast(msg, "success", toastOpts);
            })
            .catch(() => toast(msg, "success", toastOpts));
        } else if (!document.hidden) {
          toast(msg, "success", toastOpts);
        }
        void loadModelsList(undefined, { silent: true });
      }
    }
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
        : locale;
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
      handleIncomingOperations(st.operations || [], locale);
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
        setRouteState(parseHashRoute(redirectedHash));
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
            setRouteState({ route: "updates", subPath: "" });
            setTrayUpdateCheck({ ...payload });
          },
          onScreenshotCaptured: (payload) => {
            if (payload.image_base64) {
              setPendingScreenshot({ src: payload.image_base64, trace: payload.trace });
              navigateHash("#translate");
            } else if (payload.error) {
              feedbackStore.reportError("translate", payload.error, toUiLang(st.settings.language));
              navigateHash("#translate");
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
        setFatalLoadError(resolveError(err, uiLang).message);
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

    const onHash = () => setRouteState(parseHashRoute(window.location.hash));
    window.addEventListener("hashchange", onHash);
    const mq = window.matchMedia("(max-width: 900px)");
    const onMq = () => setIsTopNav(mq.matches);
    mq.addEventListener?.("change", onMq);
    void initializeSession();

    return () => {
      stopListeningForAuth();
      window.removeEventListener("hashchange", onHash);
      mq.removeEventListener?.("change", onMq);
      sseRef.current?.close();
    };
  }, []);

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

  if (managerStopped) {
    return (
      <>
        <Titlebar locale={locale} platform={data?.platform || ""} showBrand />
        <div style={{ maxWidth: "560px", margin: "96px auto", padding: "20px" }}>
          <StateBlock
            kind="empty"
            title={en ? "mistral Has Stopped" : "mistral 后台服务已安全退出"}
            message={
              en
                ? "All local inference engines have been unloaded and background polling is closed. Relaunch mistral anytime to reconnect."
                : "所有本地推理引擎均已停止卸载。再次启动 mistral 后点击下方重新连接即可。"
            }
            retryLabel={en ? "Reconnect" : "重新连接"}
            onRetry={() => {
              setManagerStopped(false);
              void initializeSession();
            }}
            lang={uiLang}
          />
        </div>
      </>
    );
  }

  const runningOps = (data?.operations || []).filter(
    (o) => o.state === "running",
  ).length;
  const runningDeployments = data?.deployments.filter((d) => d.status.state === "running").length || 0;
  const badges = useMemo(
    () =>
      computeNavBadges({
        routeHealth: data?.route_health,
        pendingPairings: data?.extension?.pending_pairings,
        runningOps,
        runningDeployments,
      }),
    [data?.route_health, data?.extension?.pending_pairings, runningOps, runningDeployments],
  );

  // 窄屏顶栏：精确测量可容纳的导航项数，溢出项收进「更多」下拉菜单，绝不无提示裁切。
  const navMeasureKey = [
    locale,
    badges.instances ?? 0,
    badges.channels?.count ?? 0,
    badges.channels?.tone ?? "",
    badges.connection?.count ?? 0,
    badges.connection?.tone ?? "",
    badges.activity ?? 0,
  ].join("|");

  useLayoutEffect(() => {
    if (!isTopNav) {
      setVisibleNavCount(99);
      return;
    }
    const navEl = navRef.current;
    const measureEl = measureNavRef.current;
    if (!navEl || !measureEl) return;
    const recalc = () => {
      const avail = navEl.clientWidth;
      if (avail <= 0) return;
      const items = [...measureEl.querySelectorAll<HTMLElement>("[data-measure-item]")];
      const moreEl = measureEl.querySelector<HTMLElement>("[data-measure-more]");
      const gap = 2;
      const moreWidth = (moreEl?.offsetWidth || 72) + gap;
      const widths = items.map((el) => el.offsetWidth);
      const total = widths.reduce((sum, w) => sum + w, 0) + Math.max(0, widths.length - 1) * gap;
      if (total <= avail) {
        setVisibleNavCount(widths.length);
        return;
      }
      let used = 0;
      let count = 0;
      const budget = Math.max(0, avail - moreWidth);
      for (let i = 0; i < widths.length; i += 1) {
        const next = used + (i > 0 ? gap : 0) + widths[i];
        if (next <= budget) {
          used = next;
          count = i + 1;
        } else {
          break;
        }
      }
      setVisibleNavCount(Math.max(1, count));
    };
    recalc();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(recalc) : null;
    ro?.observe(navEl);
    window.addEventListener("resize", recalc);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", recalc);
    };
  }, [isTopNav, navMeasureKey]);

  const navIcon = (id: RouteId) => {
    switch (id) {
      case "overview":
        return <IconLayoutGrid size={16} />;
      case "translate":
        return <IconTranslate size={16} />;
      case "instances":
        return <IconServer size={16} />;
      case "models":
        return <IconBox size={16} />;
      case "channels":
        return <IconRoute size={16} />;
      case "cache":
        return <IconDatabase size={16} />;
      case "device":
        return <IconCpu size={16} />;
      case "connection":
        return <IconTerminal size={16} />;
      case "activity":
        return <IconListChecks size={16} />;
      case "updates":
        return <IconSettings size={16} />;
    }
  };

  type NavItem = { id: RouteId; label: string; badge?: number; tone?: NavBadgeTone };
  const navGroups: {
    label?: string;
    items: NavItem[];
  }[] = [
    {
      items: [
        { id: "overview", label: t(locale, "navOverview") },
        { id: "translate", label: t(locale, "navTranslate") },
      ],
    },
    {
      label: en ? "Models & routing" : "模型与路由",
      items: [
        {
          id: "instances",
          label: t(locale, "navInstances"),
          badge: badges.instances,
        },
        { id: "models", label: t(locale, "navModels") },
        {
          id: "channels",
          label: t(locale, "navChannels"),
          badge: badges.channels?.count,
          tone: badges.channels?.tone,
        },
        { id: "cache", label: t(locale, "navCache") },
      ],
    },
    {
      label: en ? "System" : "系统",
      items: [
        { id: "device", label: t(locale, "navDevice") },
        {
          id: "connection",
          label: t(locale, "navConnection"),
          badge: badges.connection?.count,
          tone: badges.connection?.tone,
        },
        { id: "activity", label: t(locale, "navActivity"), badge: badges.activity },
        { id: "updates", label: t(locale, "navUpdates") },
      ],
    },
  ];
  const flatNavItems: NavItem[] = navGroups.flatMap((g) => g.items);
  const topVisibleItems = isTopNav ? flatNavItems.slice(0, visibleNavCount) : [];
  const topOverflowItems = isTopNav ? flatNavItems.slice(visibleNavCount) : [];
  const overflowHasActive = topOverflowItems.some((item) => item.id === routeState.route);
  const overflowErrorCount = topOverflowItems
    .filter((item) => item.tone === "error" && (item.badge ?? 0) > 0)
    .reduce((sum, item) => sum + (item.badge ?? 0), 0);
  const overflowWarnCount = topOverflowItems
    .filter((item) => item.tone === "warn" && (item.badge ?? 0) > 0)
    .reduce((sum, item) => sum + (item.badge ?? 0), 0);
  const overflowOtherCount = topOverflowItems
    .filter((item) => !item.tone && (item.badge ?? 0) > 0)
    .reduce((sum, item) => sum + (item.badge ?? 0), 0);
  const overflowBadge =
    overflowErrorCount > 0
      ? { count: overflowErrorCount, tone: "error" as const }
      : overflowWarnCount > 0
        ? { count: overflowWarnCount, tone: "warn" as const }
        : overflowOtherCount > 0
          ? { count: overflowOtherCount, tone: undefined }
          : null;

  const activePendingCount = (data?.extension?.pending_pairings || []).filter(
    (p) => p.status === "pending",
  ).length;
  const showPairingNotice = Boolean(pairingNotice && activePendingCount > 0);


  return (
    <LiveSnapshotContext.Provider value={live}>
      <Titlebar locale={locale} platform={data?.platform || ""} />

      <div class="mg-shell">
        <aside class="mg-sidebar">
          <div class="mg-sidebar-head">
            <Brand />
            <StatusDot
              tone={data && !needsAuth ? "ok" : initialLoading ? "busy" : "warn"}
            >
              {data && !needsAuth
                ? t(locale, "connected")
                : initialLoading
                  ? t(locale, "connecting")
                  : t(locale, "unauthorized")}
            </StatusDot>
          </div>

          <nav ref={navRef} class="mg-nav" aria-label={en ? "Sections" : "页面导航"}>
            {isTopNav ? (
              <>
                {topVisibleItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    class="mg-nav-btn"
                    aria-current={routeState.route === item.id ? "page" : undefined}
                    onClick={() => navigateRoute(item.id)}
                  >
                    <span class="mg-nav-btn-label">
                      {navIcon(item.id)}
                      <span>{item.label}</span>
                    </span>
                    {item.badge && item.badge > 0 ? (
                      <span class="mg-nav-count" data-tone={item.tone}>
                        {item.badge}
                      </span>
                    ) : null}
                  </button>
                ))}
                {topOverflowItems.length > 0 ? (
                  <Menu
                    label={en ? "More pages" : "更多页面"}
                    trigger={
                      <span class="mg-nav-btn mg-nav-more" aria-current={overflowHasActive ? "page" : undefined}>
                        <span class="mg-nav-btn-label">
                          <span>{en ? "More" : "更多"}</span>
                          <IconChevronDown size={14} />
                        </span>
                        {overflowBadge ? (
                          <span class="mg-nav-count" data-tone={overflowBadge.tone}>
                            {overflowBadge.count}
                          </span>
                        ) : null}
                      </span>
                    }
                    items={topOverflowItems.map((item) => ({
                      key: item.id,
                      label: (
                        <span class="mg-nav-overflow-label">
                          <span>{item.label}</span>
                          {item.badge && item.badge > 0 ? (
                            <span class="mg-nav-count" data-tone={item.tone}>
                              {item.badge}
                            </span>
                          ) : null}
                        </span>
                      ),
                      icon: navIcon(item.id),
                      onSelect: () => navigateRoute(item.id),
                    }))}
                  />
                ) : null}
                <div ref={measureNavRef} class="mg-nav-measure" aria-hidden="true">
                  {flatNavItems.map((item) => (
                    <span key={item.id} class="mg-nav-btn" data-measure-item="">
                      <span class="mg-nav-btn-label">
                        {navIcon(item.id)}
                        <span>{item.label}</span>
                      </span>
                      {item.badge && item.badge > 0 ? (
                        <span class="mg-nav-count" data-tone={item.tone}>
                          {item.badge}
                        </span>
                      ) : null}
                    </span>
                  ))}
                  <span class="mg-nav-btn mg-nav-more" data-measure-more="">
                    <span class="mg-nav-btn-label">
                      <span>{en ? "More" : "更多"}</span>
                      <IconChevronDown size={14} />
                    </span>
                    <span class="mg-nav-count">9</span>
                  </span>
                </div>
              </>
            ) : (
              navGroups.map((group, gi) => (
                <div key={gi} role="group" aria-label={group.label}>
                  {group.label ? <div class="mg-nav-group">{group.label}</div> : null}
                  {group.items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      class="mg-nav-btn"
                      aria-current={routeState.route === item.id ? "page" : undefined}
                      onClick={() => navigateRoute(item.id)}
                    >
                      <span class="mg-nav-btn-label">
                        {navIcon(item.id)}
                        <span>{item.label}</span>
                      </span>
                      {item.badge && item.badge > 0 ? (
                        <span class="mg-nav-count" data-tone={item.tone}>
                          {item.badge}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
              ))
            )}
          </nav>

          <div class="mg-sidebar-foot">
            <span>{data?.version ? `v${data.version.replace(/^v/, "")}` : ""}</span>
            {data ? <span>{data.selected_backend.toUpperCase()}</span> : null}
          </div>
        </aside>

        <div class="mg-main-scroll">
          <main
            class={
              routeState.route === "translate" ? "mg-main wide" : "mg-main"
            }
          >
            {showPairingNotice && pairingNotice ? (
              <div class="feedback-banner mg-pairing-notice" data-tone="info" role="status">
                <div class="feedback-banner-row">
                  <div class="feedback-banner-content">
                    {pairingNotice.mode === "deferred"
                      ? en
                        ? `Pairing request from ${pairingNotice.name} (code ${pairingNotice.code}) is waiting.`
                        : `收到来自「${pairingNotice.name}」的配对请求（核对码 ${pairingNotice.code}），输入完成后再弹窗。`
                      : en
                        ? `You can continue approving pairing requests in Clients & API.`
                        : `可在「客户端与 API」继续审批。`}
                  </div>
                  <div class="mg-pairing-notice-actions">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        if (pairingNotice.mode === "deferred") {
                          window.dispatchEvent(
                            new CustomEvent("mistral:review-pairing", { detail: pairingNotice.requestId }),
                          );
                        } else {
                          navigateRoute("connection");
                        }
                      }}
                    >
                      {pairingNotice.mode === "deferred"
                        ? en
                          ? "Review"
                          : "查看"
                        : en
                          ? "Open"
                          : "去审批"}
                    </Button>
                    <button
                      type="button"
                      class="ui-icon-btn ghost sm"
                      aria-label={en ? "Dismiss notice" : "关闭提示"}
                      onClick={() => setPairingNotice(null)}
                    >
                      <IconClose size={14} />
                    </button>
                  </div>
                </div>
              </div>
            ) : null}
            {initialLoading && !data ? (
              <StateBlock
                kind="loading"
                message={
                  en
                    ? "Connecting to local mistral manager…"
                    : "正在连接本机 mistral 服务…"
                }
                lang={uiLang}
              />
            ) : needsAuth ? (
              <StateBlock
                kind="unauthorized"
                title={
                  en ? "Authentication Required" : "需要验证本机访问 Token"
                }
                message={t(locale, "loginHint")}
                action={authPrompt === "dismissed" ? (
                  <Button
                    variant="primary"
                    ref={reopenLoginRef}
                    onClick={() => setAuthPrompt("open")}
                  >
                    {en ? "Enter Access Token" : "输入访问 Token 连接"}
                  </Button>
                ) : undefined}
                lang={uiLang}
              />
            ) : fatalLoadError && !data ? (
              <StateBlock
                kind="failed"
                title={en ? "Cannot Reach Manager" : "无法连接本地管理器"}
                message={fatalLoadError}
                onRetry={() => void initializeSession()}
                lang={uiLang}
              />
            ) : data ? (
              (() => {
                const renderPage = (route: RouteId, active: boolean) => {
                  switch (route) {
                    case "overview":
                      return (
                        <OverviewPage
                          data={data}
                          live={live}
                          sseConnected={sseConnected}
                          locale={locale}
                          onRefresh={async () => {
                            await loadStatus();
                            await loadModelsList();
                          }}
                          onNavigate={navigateRoute}
                          active={active}
                        />
                      );
                    case "translate":
                      return (
                        <TranslatePage
                          data={data}
                          deviceInfo={deviceInfo}
                          locale={locale}
                          active={active}
                          pendingScreenshot={pendingScreenshot}
                          onClearPendingScreenshot={() => setPendingScreenshot(null)}
                          onRefresh={async () => {
                            await loadStatus();
                          }}
                          onNavigate={navigateRoute}
                        />
                      );
                    case "instances":
                      return (
                        <DeploymentsPage
                          data={data}
                          subPath={routeState.route === "instances" ? routeState.subPath : ""}
                          installedModels={installedModels}
                          locale={locale}
                          onRefresh={async (trace) => {
                            await loadStatus(trace);
                            await loadModelsList(trace);
                          }}
                          onNavigateHash={navigateHash}
                          active={active}
                        />
                      );
                    case "models":
                      return (
                        <ModelsPage
                          data={data}
                          installedModels={installedModels}
                          deviceInfo={deviceInfo}
                          locale={locale}
                          onNavigate={navigateRoute}
                          onRefresh={async () => {
                            await loadStatus();
                            await loadModelsList();
                          }}
                          active={active}
                        />
                      );
                    case "channels":
                      return (
                        <ChannelsPage
                          data={data}
                          subPath={routeState.route === "channels" ? routeState.subPath : ""}
                          onConsumeSubPath={() => replaceHash("#channels")}
                          locale={locale}
                          onNavigate={navigateRoute}
                          active={active}
                        />
                      );
                    case "cache":
                      return (
                        <CachePage
                          data={data}
                          locale={locale}
                          onNavigate={navigateRoute}
                          onRefresh={async () => {
                            await loadStatus();
                          }}
                          active={active}
                        />
                      );
                    case "device":
                      return (
                        <DevicePage
                          deviceInfo={deviceInfo}
                          data={data}
                          locale={locale}
                          onDetect={detectDevice}
                          active={active}
                        />
                      );
                    case "connection":
                      return (
                        <ConnectionPage
                          data={data}
                          locale={locale}
                          onRefresh={async () => {
                            await loadStatus();
                          }}
                          active={active}
                        />
                      );
                    case "activity":
                      return (
                        <ActivityPage
                          operations={data.operations || []}
                          onNavigate={navigateRoute}
                          locale={locale}
                          onRefresh={async () => {
                            await loadStatus();
                            await loadModelsList();
                          }}
                          active={active}
                        />
                      );
                    case "updates":
                      return (
                        <SettingsPage
                          data={data}
                          locale={locale}
                          active={active}
                          themePreview={themePreview}
                          trayUpdateCheck={trayUpdateCheck}
                          onRefresh={async (trace) => {
                            themeOverrideRef.current = null;
                            setThemePreview(null);
                            await loadStatus(trace);
                          }}
                          onLocaleSaved={(loc) => {
                            setLocale(loc);
                            document.documentElement.lang = loc;
                          }}
                          onThemePreview={(th) => {
                            themeOverrideRef.current = th;
                            setThemePreview(th);
                          }}
                          onManagerQuit={() => {
                            sseRef.current?.close();
                            sseRef.current = null;
                            desktopReadyRef.current = false;
                            statusGenGuardRef.current.reset();
                            setLive(null);
                            setSseConnected(false);
                            syncSchedulerRef.current?.stop();
                            setManagerStopped(true);
                          }}
                        />
                      );
                  }
                };
                return Array.from(visitedRoutes).map((route) => {
                  const isActive = routeState.route === route;
                  return (
                    <div
                      key={route}
                      class={isActive ? "mg-page-slot page-enter" : "mg-page-slot"}
                      hidden={!isActive}
                      aria-hidden={!isActive}
                    >
                      {renderPage(route, isActive)}
                    </div>
                  );
                });
              })()
            ) : null}
          </main>
        </div>
      </div>

      {/* M-43: Language selection modal only shown when settings.language === "" */}
      <LanguageModal
        open={Boolean(data && !data.settings.language && !needsAuth)}
        onSelected={async (chosen) => {
          await api("/api/v1/settings", { language: chosen });
          setLocale(chosen);
          document.documentElement.lang = chosen;
          await loadStatus();
        }}
      />

      <LoginModal
        open={loginOpen}
        locale={locale}
        onSuccess={async () => {
          setAuthPrompt("idle");
          await initializeSession();
        }}
        onDismiss={dismissLogin}
      />

      {data && !needsAuth ? (
        <PairingDialog
          pending={data.extension?.pending_pairings || []}
          en={en}
          onDecided={async () => {
            await loadStatus();
          }}
          onNotice={setPairingNotice}
        />
      ) : null}

      <ConfirmHost lang={uiLang} />
      <ToastViewport lang={uiLang} />
    </LiveSnapshotContext.Provider>
  );
}
