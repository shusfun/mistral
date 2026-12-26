import { useCallback, useEffect, useState } from "preact/hooks";
import { resolveError, toast, type UiLang } from "@shared/design-system";
import { api } from "../../api";
import type { BackendResolutionView } from "../../deployment-ops";
import type { CatalogAsset } from "../../types";

export type CatalogRepo = {
  id: string;
  name?: string;
  description?: string;
  format?: string;
};

export interface LocalAssetsState {
  repositories: CatalogRepo[];
  selectedRepo: string;
  customRepo: string;
  backend: string;
  backendResolution: BackendResolutionView | null;
  engineAsset: CatalogAsset | null;
  catalogModels: CatalogAsset[];
  assetErrors: Record<string, string>;
  loaded: boolean;
}

const sessionCache: LocalAssetsState = {
  repositories: [],
  selectedRepo: "",
  customRepo: "",
  backend: "",
  backendResolution: null,
  engineAsset: null,
  catalogModels: [],
  assetErrors: {},
  loaded: false,
};

export function useLocalAssets(initialBackend: string, uiLang: UiLang) {
  const en = uiLang === "en";
  const [state, setState] = useState<LocalAssetsState>(() => ({
    ...sessionCache,
    backend: sessionCache.loaded
      ? sessionCache.backend || initialBackend || "auto"
      : initialBackend || "auto",
  }));
  const [loading, setLoading] = useState(false);

  const commit = useCallback((patch: Partial<LocalAssetsState>) => {
    Object.assign(sessionCache, patch);
    setState((prev) => ({ ...prev, ...patch }));
  }, []);

  const fetchAssets = useCallback(
    async (opts?: {
      refresh?: boolean;
      backend?: string;
      repository?: string;
      silent?: boolean;
    }): Promise<boolean> => {
      const refresh = Boolean(opts?.refresh);
      const backendArg = opts?.backend ?? sessionCache.backend ?? initialBackend ?? "auto";
      const repoArg =
        opts?.repository ?? (sessionCache.customRepo.trim() || sessionCache.selectedRepo);

      setLoading(true);
      try {
        const params = new URLSearchParams();
        if (backendArg) params.set("backend", backendArg);
        if (repoArg) params.set("repository", repoArg);
        if (refresh) params.set("refresh", "1");

        const res = await api<{
          engine?: CatalogAsset;
          models?: CatalogAsset[];
          errors?: Record<string, string>;
          backend_requested?: string;
          backend_resolved?: string;
          backend_reason?: string;
          backend_gpu?: string;
        }>(`/api/v1/assets?${params.toString()}`, undefined, {
          silent: opts?.silent,
        });

        const nextResolution: BackendResolutionView = {
          backend_requested: res.backend_requested || backendArg || "auto",
          backend_resolved: res.backend_resolved,
          backend_reason: res.backend_reason,
          backend_gpu: res.backend_gpu,
        };
        commit({
          loaded: true,
          backend: backendArg,
          backendResolution: nextResolution,
          engineAsset: res.engine || null,
          catalogModels: res.models || [],
          assetErrors: res.errors || {},
        });
        if (refresh) {
          toast(
            en
              ? "Refreshed available runtime and model list."
              : "已刷新可用运行时与模型列表。",
            "success",
          );
        }
        return true;
      } catch (err) {
        const resolved = resolveError(err, uiLang);
        commit({
          assetErrors: { models: resolved.code || "networkError" },
        });
        return false;
      } finally {
        setLoading(false);
      }
    },
    [commit, en, initialBackend, uiLang],
  );

  useEffect(() => {
    if (sessionCache.loaded) return;
    void (async () => {
      try {
        const cat = await api<{ repositories: CatalogRepo[] }>(
          "/api/v1/catalog",
          undefined,
          { silent: true },
        );
        const repos = cat.repositories || [];
        const first = repos[0]?.id || "";
        commit({ repositories: repos, selectedRepo: first });
        await fetchAssets({
          refresh: false,
          backend: initialBackend || "auto",
          repository: first,
          silent: true,
        });
      } catch {
        await fetchAssets({
          refresh: false,
          backend: initialBackend || "auto",
          repository: "",
          silent: true,
        });
      }
    })();
  }, []);

  const setSelectedRepo = useCallback(
    (repo: string) => commit({ selectedRepo: repo }),
    [commit],
  );

  const setCustomRepo = useCallback(
    (repo: string) => commit({ customRepo: repo }),
    [commit],
  );

  const setBackend = useCallback(
    (backend: string) => commit({ backend }),
    [commit],
  );

  return {
    ...state,
    loading,
    fetchAssets,
    setSelectedRepo,
    setCustomRepo,
    setBackend,
  };
}
