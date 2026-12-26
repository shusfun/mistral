import { normalizeSiteRules, rebuildContextMenus, registerSite } from "./background-menus";
import {
  checkApiCompatibility,
  clearLegacyBrowserCache,
  inspectLegacyBrowserCache,
  pollManagerPairing,
  probeManagerHealth,
  requestManagerPairing,
  sendManagerHeartbeat,
  type ManagerRoute,
} from "./manager-client";
import {
  AUTH_KEY,
  CONFIG_KEY,
  configFrom,
  publicConfig,
  requireValue,
  type Config,
  type SiteRule,
} from "./types";

export interface AdminHandlerDeps {
  getConfig: () => Promise<Config>;
  readManagerToken: () => Promise<string>;
  saveManagerToken: (token: string, bundleVersion?: string) => Promise<void>;
  clearManagerToken: () => Promise<void>;
  observeManagerBundleVersion: (observed?: string) => Promise<void>;
  setBaselineBundleVersion: (version?: string) => void;
  rememberRoutes: (routes: ManagerRoute[] | undefined) => void;
  clearRoutes: () => void;
  setLastRouting: (routing: string) => void;
  invalidateCapabilities: () => void;
  refreshLimits: (localUrl: string, token: string) => void;
  pairingCancelTracker: {
    cancel: (requestId: string) => void;
    isCancelled: (requestId: string) => boolean;
    clear: (requestId: string) => void;
  };
  clearTraces: () => Promise<void>;
  enqueueSetting: <T>(fn: () => Promise<T>) => Promise<T>;
}

export async function handleAdminMessage(
  m: any,
  deps: AdminHandlerDeps,
): Promise<any> {
  switch (m.type) {
    case "PRIVATE": {
      const stored = await chrome.storage.local.get([
        "sites",
        "site.rules",
        "ui.progressVisible",
        "ui.theme",
        "ui.locale",
        "ui.translationStyle",
        AUTH_KEY,
      ]);
      const { [AUTH_KEY]: authEntry, ...publicStored } = stored;
      return {
        ...publicConfig(await deps.getConfig()),
        paired: Boolean(authEntry?.token),
        ...publicStored,
        siteRules: normalizeSiteRules(stored.sites, stored["site.rules"]),
      };
    }
    case "MANAGER_STATUS": {
      const base = configFrom(m.config || {}, await deps.getConfig());
      const token = await deps.readManagerToken();
      const health = await probeManagerHealth(base.localUrl);
      void deps.observeManagerBundleVersion(health.extensionVersion);
      if (!health.reachable) {
        return {
          reachable: false,
          updating: false,
          paired: Boolean(token),
        };
      }
      if (!health.ok) {
        return {
          reachable: true,
          updating: true,
          paired: Boolean(token),
          managerVersion: health.version,
        };
      }
      const healthCompat = checkApiCompatibility(
        health.apiVersion,
        health.minClientApiVersion,
      );
      if (!healthCompat.compatible) {
        return {
          reachable: true,
          updating: false,
          paired: Boolean(token),
          managerVersion: health.version,
          apiVersion: health.apiVersion,
          compatible: false,
          incompatibleReason: healthCompat.reason,
        };
      }
      if (!token) {
        return {
          reachable: true,
          updating: false,
          paired: false,
          managerVersion: health.version,
          apiVersion: health.apiVersion,
          compatible: true,
        };
      }
      try {
        // Heartbeat must never wake a sleeping manager (maxWaitMs: 0).
        const hb = await sendManagerHeartbeat(
          base.localUrl,
          token,
          chrome.runtime.getManifest().version,
          fetch,
          { maxWaitMs: 0 },
        );
        void deps.observeManagerBundleVersion(hb.extension_version);
        deps.rememberRoutes(hb.routes);
        if (hb.routing) deps.setLastRouting(hb.routing);
        deps.invalidateCapabilities();
        deps.refreshLimits(base.localUrl, token);
        const hbCompat = checkApiCompatibility(
          hb.api_version ?? health.apiVersion,
          hb.min_client_api_version ?? health.minClientApiVersion,
        );
        return {
          reachable: true,
          updating: false,
          paired: true,
          managerVersion: hb.manager_version,
          apiVersion: hb.api_version ?? health.apiVersion,
          compatible: hbCompat.compatible,
          incompatibleReason: hbCompat.compatible
            ? undefined
            : hbCompat.reason,
          routing: hb.routing,
          routes: hb.routes,
          defaultTargetLang: hb.default_target_lang,
          cloudConfigured: hb.cloud_configured,
        };
      } catch (err) {
        const code =
          err instanceof Error ? err.message : "MANAGER_CONNECTION_ERROR";
        if (code === "MANAGER_UNPAIRED") {
          await deps.clearManagerToken();
          deps.clearRoutes();
          deps.invalidateCapabilities();
          return {
            reachable: true,
            updating: false,
            paired: false,
            managerVersion: health.version,
            apiVersion: health.apiVersion,
          };
        }
        // Non-auth heartbeat errors keep paired=true and report connectionError (E-07).
        return {
          reachable: true,
          updating: false,
          paired: true,
          connectionError: code,
          managerVersion: health.version,
          apiVersion: health.apiVersion,
          compatible: true,
        };
      }
    }
    case "UNPAIR": {
      await deps.clearManagerToken();
      deps.clearRoutes();
      deps.invalidateCapabilities();
      return { unpaired: true };
    }
    case "PAIR_REQUEST": {
      const base = configFrom(m.config || {}, await deps.getConfig());
      // Do not persist localUrl until pairing is approved (E-06).
      return await requestManagerPairing(
        base.localUrl,
        chrome.runtime.id,
        chrome.runtime.getManifest().version,
      );
    }
    case "PAIR_CANCEL": {
      if (typeof m.requestId === "string" && m.requestId.trim()) {
        deps.pairingCancelTracker.cancel(m.requestId);
      }
      return { cancelled: true };
    }
    case "PAIR_POLL": {
      const requestId = String(m.requestId || "").trim();
      if (deps.pairingCancelTracker.isCancelled(requestId)) {
        return { status: "cancelled" };
      }
      const base = m.config?.localUrl
        ? configFrom(m.config, await deps.getConfig())
        : await deps.getConfig();
      const poll = await pollManagerPairing(base.localUrl, requestId);
      // Re-check cancellation after awaiting network so late approved responses are dropped (E-06).
      if (deps.pairingCancelTracker.isCancelled(requestId)) {
        return { status: "cancelled" };
      }
      if (poll.status === "approved" && poll.token) {
        await chrome.storage.local.set({ [CONFIG_KEY]: base });
        await deps.saveManagerToken(poll.token, poll.extensionVersion);
        deps.setBaselineBundleVersion(poll.extensionVersion);
        deps.pairingCancelTracker.clear(requestId);
        deps.invalidateCapabilities();
        deps.refreshLimits(base.localUrl, poll.token);
      }
      return poll;
    }
    case "SAVE": {
      return await deps.enqueueSetting(async () => {
        const prev = await deps.getConfig();
        const c = configFrom(m.config, prev);
        await chrome.storage.local.set({ [CONFIG_KEY]: c });
        return publicConfig(c);
      });
    }
    case "PREFERENCES": {
      requireValue(
        ["system", "light", "dark"].includes(m.theme) &&
          typeof m.visible === "boolean",
        "INVALID_PREFERENCES",
      );
      const updates: Record<string, unknown> = {
        "ui.theme": m.theme,
        "ui.progressVisible": m.visible,
      };
      if (typeof m.locale === "string") updates["ui.locale"] = m.locale;
      if (m.translationStyle && typeof m.translationStyle === "object") {
        updates["ui.translationStyle"] = m.translationStyle;
      }
      await chrome.storage.local.set(updates);
      if (typeof m.locale === "string") void rebuildContextMenus();
      return { saved: true };
    }
    case "DISPLAY":
      await chrome.storage.local.set({ "ui.progressVisible": !!m.visible });
      return { saved: true };
    case "SAVE_SITE_RULE": {
      const siteOrigin = String(m.origin || "").trim();
      requireValue(
        siteOrigin.length > 0 && siteOrigin.length <= 200,
        "INVALID_CONFIG",
      );
      const rule: SiteRule = m.rule || {};
      const stored = await chrome.storage.local.get(["sites", "site.rules"]);
      const sites = { ...(stored.sites || {}) };
      const rules = normalizeSiteRules(stored.sites, stored["site.rules"]);
      if (!m.rule || Object.keys(rule).length === 0) {
        delete sites[siteOrigin];
        delete rules[siteOrigin];
        await registerSite(siteOrigin, "default");
      } else {
        rules[siteOrigin] = rule;
        if (rule.mode === "auto") sites[siteOrigin] = true;
        else delete sites[siteOrigin];
        await registerSite(siteOrigin, rule.mode || "default");
      }
      await chrome.storage.local.set({ sites, "site.rules": rules });
      return { sites, siteRules: rules };
    }
    case "REMOVE_SITE": {
      const stored = await chrome.storage.local.get(["sites", "site.rules"]);
      const sites = { ...stored.sites };
      const rules = normalizeSiteRules(stored.sites, stored["site.rules"]);
      delete sites[m.origin];
      delete rules[m.origin];
      await chrome.storage.local.set({ sites, "site.rules": rules });
      await registerSite(m.origin, "default");
      return { sites, siteRules: rules };
    }
    case "LEGACY_CACHE_STATUS":
      return await inspectLegacyBrowserCache();
    case "LEGACY_CACHE_CLEAR":
      return await clearLegacyBrowserCache();
    case "TRACE_CLEAR":
      await deps.clearTraces();
      return { cleared: true };
    default:
      throw Error("UNKNOWN_OPERATION");
  }
}
