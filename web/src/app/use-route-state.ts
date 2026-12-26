import { useEffect, useRef, useState } from "preact/hooks";
import { feedbackStore } from "@shared/design-system";
import { parseHashRoute } from "../long-task";
import { redirectLegacyHash } from "../routes";
import type { RouteId } from "../types";
import { GLOBAL_BANNER_SCOPES, ROUTE_BANNER_SCOPES } from "./banner-scopes";

export function readInitialRouteState() {
  const redirected = redirectLegacyHash(window.location.hash);
  if (redirected) {
    window.history.replaceState(null, "", redirected);
    return parseHashRoute(redirected);
  }
  return parseHashRoute(window.location.hash);
}

export function useRouteState() {
  const [routeState, setRouteState] = useState(readInitialRouteState);
  const [visitedRoutes, setVisitedRoutes] = useState<Set<RouteId>>(
    () => new Set([routeState.route]),
  );
  const navRef = useRef<HTMLElement | null>(null);
  const prevRouteRef = useRef<RouteId>(routeState.route);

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

  useEffect(() => {
    const onHash = () => {
      const redirected = redirectLegacyHash(window.location.hash);
      if (redirected) {
        window.history.replaceState(null, "", redirected);
        setRouteState(parseHashRoute(redirected));
        return;
      }
      setRouteState(parseHashRoute(window.location.hash));
    };
    window.addEventListener("hashchange", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
    };
  }, []);

  const navigateHash = (hash: string) => {
    const target = redirectLegacyHash(hash) ?? hash;
    window.location.hash = target;
    setRouteState(parseHashRoute(target));
  };

  const replaceHash = (hash: string) => {
    const target = redirectLegacyHash(hash) ?? hash;
    window.history.replaceState(null, "", target);
    setRouteState(parseHashRoute(target));
  };

  const navigateRoute = (route: RouteId, subPath?: string) => {
    navigateHash(subPath ? `#${route}/${encodeURIComponent(subPath)}` : `#${route}`);
  };

  return {
    routeState,
    setRouteState,
    visitedRoutes,
    navRef,
    navigateHash,
    replaceHash,
    navigateRoute,
  };
}
