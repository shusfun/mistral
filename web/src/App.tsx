import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Button, ConfirmHost, StateBlock, ToastViewport } from "@shared/design-system";
import { api } from "./api";
import { AppSidebar } from "./app/AppSidebar";
import { ManagerStoppedView } from "./app/ManagerStoppedView";
import { renderPage, type RenderPageContext } from "./app/render-page";
import { useRouteState } from "./app/use-route-state";
import { useStatusSession } from "./app/use-status-session";
import { LanguageModal, LoginModal } from "./components/Modals";
import { PairingDialog } from "./components/PairingDialog";
import { Titlebar } from "./components/Titlebar";
import { t, toUiLang } from "./i18n";
import { LiveSnapshotContext } from "./live-context";
import { computeNavBadges } from "./nav-badges";
import { buildNavGroups } from "./routes";

export function App() {
  const {
    routeState,
    setRouteState,
    visitedRoutes,
    navRef,
    navigateHash,
    replaceHash,
    navigateRoute,
  } = useRouteState();

  const session = useStatusSession({ setRouteState, navigateHash, navigateRoute });
  const {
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
    initializeSession,
    dismissLogin,
    stopSession,
  } = session;

  const [isRail, setIsRail] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 900px)").matches : false,
  );
  const reopenLoginRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 900px)");
    const onMq = () => setIsRail(mq.matches);
    mq.addEventListener?.("change", onMq);
    return () => {
      mq.removeEventListener?.("change", onMq);
    };
  }, []);

  useEffect(() => {
    if (authPrompt === "dismissed") reopenLoginRef.current?.focus();
  }, [authPrompt]);

  const runningOps = (data?.operations || []).filter((o) => o.state === "running").length;
  const runningDeployments =
    data?.deployments.filter((d) => d.status.state === "running").length || 0;
  const pendingGlossary = data?.glossary?.pending;

  const badges = useMemo(
    () =>
      computeNavBadges({
        routeHealth: data?.route_health,
        routeOrder: data ? data.route_order : undefined,
        channels: data ? data.channels : undefined,
        pendingPairings: data?.extension?.pending_pairings,
        pendingGlossary,
        deployments: data?.deployments,
        operations: data?.operations,
        runningOps,
        runningDeployments,
      }),
    [
      data,
      pendingGlossary,
      runningOps,
      runningDeployments,
    ],
  );
  const navGroups = useMemo(() => buildNavGroups(locale, badges), [locale, badges]);

  if (managerStopped) {
    return (
      <ManagerStoppedView
        locale={locale}
        platform={data?.platform || ""}
        onReconnect={() => {
          setManagerStopped(false);
          void initializeSession();
        }}
      />
    );
  }

  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const loginOpen = authPrompt === "open";
  const needsAuth = authPrompt !== "idle";
  const hasUpdateAvailable = Boolean(
    trayUpdateCheck?.result?.available ||
      (data?.update_result as { available?: unknown } | undefined)?.available === true,
  );

  const pageCtx: RenderPageContext | null = data
    ? {
        data,
        live,
        sseConnected,
        locale,
        routeState,
        installedModels,
        deviceInfo,
        deviceDetectState,
        themePreview,
        trayUpdateCheck,
        pendingScreenshot,
        onClearPendingScreenshot: () => setPendingScreenshot(null),
        onRefreshStatus: loadStatus,
        onRefreshModels: loadModelsList,
        onDetectDevice: detectDevice,
        onRefreshSettings: async (trace) => {
          themeOverrideRef.current = null;
          setThemePreview(null);
          await loadStatus(trace);
        },
        onLocaleSaved: (loc) => {
          setLocale(loc);
          document.documentElement.lang = loc;
        },
        onThemePreview: (th) => {
          themeOverrideRef.current = th;
          setThemePreview(th);
        },
        onManagerQuit: stopSession,
        onNavigate: navigateRoute,
        onReplaceHash: replaceHash,
      }
    : null;

  return (
    <LiveSnapshotContext.Provider value={live}>
      <Titlebar locale={locale} platform={data?.platform || ""} />

      <div class="mg-shell" data-rail={isRail ? "true" : undefined}>
        <AppSidebar
          locale={locale}
          data={data}
          needsAuth={needsAuth}
          initialLoading={initialLoading}
          isRail={isRail}
          navRef={navRef}
          navGroups={navGroups}
          currentRoute={routeState.route}
          hasUpdateAvailable={hasUpdateAvailable}
          onNavigate={navigateRoute}
          onStopSession={stopSession}
        />

        <div class="mg-main-scroll">
          <main class={routeState.route === "translate" ? "mg-main wide" : "mg-main"}>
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
                title={en ? "Authentication Required" : "需要验证本机访问 Token"}
                message={t(locale, "loginHint")}
                action={
                  authPrompt === "dismissed" ? (
                    <Button
                      variant="primary"
                      ref={reopenLoginRef}
                      onClick={() => setAuthPrompt("open")}
                    >
                      {en ? "Enter Access Token" : "输入访问 Token 连接"}
                    </Button>
                  ) : undefined
                }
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
            ) : pageCtx ? (
              Array.from(visitedRoutes).map((route) => {
                const isActive = routeState.route === route;
                return (
                  <div
                    key={route}
                    class={isActive ? "mg-page-slot page-enter" : "mg-page-slot"}
                    hidden={!isActive}
                    aria-hidden={!isActive}
                  >
                    {renderPage(route, isActive, pageCtx)}
                  </div>
                );
              })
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

      {data && !needsAuth && data.settings.language ? (
        <PairingDialog
          pending={data.extension?.pending_pairings || []}
          en={en}
          onDecided={async () => {
            await loadStatus();
          }}
        />
      ) : null}

      <ConfirmHost lang={uiLang} />
      <ToastViewport lang={uiLang} />
    </LiveSnapshotContext.Provider>
  );
}
