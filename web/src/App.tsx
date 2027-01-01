import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Button, ConfirmHost, StateBlock, ToastViewport } from "@shared/design-system";
import { AppSidebar } from "./app/AppSidebar";
import { renderPage, type RenderPageContext } from "./app/render-page";
import { useRouteState } from "./app/use-route-state";
import { useStatusSession } from "./app/use-status-session";
import { LoginModal } from "./components/Modals";
import { t, toUiLang } from "./i18n";
import { LiveSnapshotContext } from "./live-context";
import { computeNavBadges } from "./nav-badges";
import { buildNavGroups } from "./routes";

export function App() {
  const {
    routeState,
    visitedRoutes,
    navRef,
    navigateRoute,
  } = useRouteState();

  const session = useStatusSession({ navigateRoute });
  const {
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

  const runningDeployments =
    data?.deployments.filter((d) => d.status.state === "running").length || 0;

  const badges = useMemo(
    () =>
      computeNavBadges({
        deployments: data?.deployments,
        runningDeployments,
      }),
    [data, runningDeployments],
  );
  const navGroups = useMemo(() => buildNavGroups(locale, badges), [locale, badges]);

  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const loginOpen = authPrompt === "open";
  const needsAuth = authPrompt !== "idle";

  const pageCtx: RenderPageContext | null = data
    ? {
        data,
        locale,
        onRefreshStatus: loadStatus,
        onNavigate: navigateRoute,
      }
    : null;

  return (
    <LiveSnapshotContext.Provider value={live}>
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
          onNavigate={navigateRoute}
        />

        <div class="mg-main-scroll">
          <main class={routeState.route === "translate" ? "mg-main wide" : "mg-main"}>
            {initialLoading && !data ? (
              <StateBlock
                kind="loading"
                message={
                  en
                    ? "Connecting to local mistral service…"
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
                title={en ? "Cannot Reach Service" : "无法连接本地服务"}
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

      <LoginModal
        open={loginOpen}
        locale={locale}
        onSuccess={async () => {
          setAuthPrompt("idle");
          await initializeSession();
        }}
        onDismiss={dismissLogin}
      />

      <ConfirmHost lang={uiLang} />
      <ToastViewport lang={uiLang} />
    </LiveSnapshotContext.Provider>
  );
}
