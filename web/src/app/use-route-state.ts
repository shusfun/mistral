import { useEffect, useRef, useState } from "preact/hooks";
import { feedbackStore } from "@shared/design-system";
import { parseHashRoute } from "../long-task";
import type { RouteId } from "../types";
import { GLOBAL_BANNER_SCOPES, ROUTE_BANNER_SCOPES } from "./banner-scopes";

export function readInitialRouteState() {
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
      setRouteState(parseHashRoute(window.location.hash));
    };
    window.addEventListener("hashchange", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
    };
  }, []);

  const navigateRoute = (route: RouteId, subPath?: string) => {
    const hash = subPath ? `#${route}/${encodeURIComponent(subPath)}` : `#${route}`;
    window.location.hash = hash;
    setRouteState(parseHashRoute(hash));
  };

  return {
    routeState,
    visitedRoutes,
    navRef,
    navigateRoute,
  };
}
