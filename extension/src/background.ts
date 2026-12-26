import {
  AUTH_KEY,
  CONFIG_KEY,
  DEFAULTS,
  configFrom,
  normalizeLang,
  publicConfig,
  requireValue,
  sha256,
  type Config,
  type SiteRule,
  type Trace,
} from "./types";
import {
  TraceBuffer,
  childTrace,
  newTrace,
  sanitizeTrace,
  validTrace,
} from "./trace";
import { IndexedTraceSink } from "./trace-idb";
import {
  buildTempNeverSiteFeedback,
  classifyActivationError,
  isInjectablePageUrl,
  shouldAllowNeverSiteTranslate,
  type ActionFeedback,
} from "./action-feedback";
import {
  clearLegacyBrowserCache,
  fetchManagerCapabilities,
  inspectLegacyBrowserCache,
  lookupManagerBatch,
  pollManagerPairing,
  probeManagerHealth,
  requestManagerPairing,
  saveRevisionToManager,
  sendManagerHeartbeat,
  showManagerDesktopOrWeb,
  streamManagerTranslate,
  updateManagerStreamPriority,
  checkApiCompatibility,
  type ManagerRoute,
  type StreamEvent,
  type StreamSegmentInput,
} from "./manager-client";
import {
  createActiveTabTracker,
  createCapabilitiesCache,
  createPairingCancelTracker,
  createReloadGuard,
  createStreamGate,
  createTabEventForwarder,
  createTabStreamRegistry,
  executeManagerCall,
  RELOAD_IDLE_QUIET_MS,
} from "./manager-gateway";
import {
  DEFAULT_TRANSLATION_LIMITS,
  chunkSegmentsByLimits,
  splitOversizedSegments,
  unicodeLength,
  type TranslationLimits,
} from "./segments";

const ready = chrome.storage.local.setAccessLevel({
  accessLevel: "TRUSTED_CONTEXTS",
});

const traceSink = new IndexedTraceSink();
const traces = new TraceBuffer(traceSink);

function record(
  t: Trace,
  event: string,
  fields?: Partial<import("./types").TraceEvent>,
) {
  traces.record(t, event, fields);
}

const own = (s: chrome.runtime.MessageSender) =>
  s.id === chrome.runtime.id && !!s.url?.startsWith(chrome.runtime.getURL(""));

const senderOrigin = (s: chrome.runtime.MessageSender) => {
  try {
    const u = new URL(s.url || s.tab?.url || "");
    if (/^https?:$/.test(u.protocol)) return u.origin;
    if (u.protocol === "file:") return "file://";
    if (u.protocol === "chrome-extension:") return u.origin;
    return "";
  } catch {
    return "";
  }
};

const activeTabTracker = createActiveTabTracker(() =>
  chrome.tabs.query({ active: true }),
);
const tabStreamRegistry = createTabStreamRegistry();

async function refreshActiveTabs() {
  await activeTabTracker.refresh();
}

async function isTabActive(tabId: number): Promise<boolean> {
  return activeTabTracker.isTabActive(tabId);
}

function normalizeSiteRules(
  rawSites: unknown,
  rawRules: unknown,
): Record<string, SiteRule> {
  const merged: Record<string, SiteRule> = {};
  if (rawSites && typeof rawSites === "object") {
    for (const [k, v] of Object.entries(rawSites as Record<string, unknown>)) {
      if (v === true) merged[k] = { mode: "auto" };
    }
  }
  if (rawRules && typeof rawRules === "object") {
    for (const [k, v] of Object.entries(rawRules as Record<string, any>)) {
      if (v && typeof v === "object") {
        merged[k] = { ...merged[k], ...v };
      }
    }
  }
  return merged;
}

async function config(): Promise<Config> {
  await ready;
  const d = await chrome.storage.local.get(CONFIG_KEY);
  return configFrom(d[CONFIG_KEY] || {}, DEFAULTS);
}

async function readManagerToken(): Promise<string> {
  await ready;
  const d = await chrome.storage.local.get(AUTH_KEY);
  return typeof d[AUTH_KEY]?.token === "string" ? d[AUTH_KEY].token : "";
}

async function saveManagerToken(token: string, bundleVersion?: string) {
  await chrome.storage.local.set({
    [AUTH_KEY]: {
      token,
      pairedAt: Date.now(),
      ...(bundleVersion ? { bundleVersion } : {}),
    },
  });
}

async function clearManagerToken() {
  await chrome.storage.local.remove(AUTH_KEY);
}

// Auto-reload tracking when manager updates the unpacked extension directory (ADR 0005 / Stage 3).
let baselineBundleVersion: string | null = null;

// Route labels and input limits from the last heartbeat/capabilities call (in memory only).
const routeLabels = new Map<string, ManagerRoute>();
let lastRouting = "";

function computeRouteFingerprint(): string {
  const parts = Array.from(routeLabels.values())
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => `${r.id}:${r.model}:${r.state}`);
  return `${lastRouting}|${parts.join(",")}`;
}

const capabilitiesCache = createCapabilitiesCache<TranslationLimits>({
  fetcher: (localUrl, token) => fetchManagerCapabilities(localUrl, token),
  defaultLimits: () => ({ ...DEFAULT_TRANSLATION_LIMITS }),
});

const streamGate = createStreamGate(4);
const lookupGate = createStreamGate(2);
const pairingCancelTracker = createPairingCancelTracker(32);

const reloadGuard = createReloadGuard({
  idleQuietMs: RELOAD_IDLE_QUIET_MS,
  onBeforeReload: async (activeTabs) => {
    await Promise.allSettled(
      activeTabs.map((tabId) =>
        chrome.tabs
          .sendMessage(tabId, {
            type: "CONTROL",
            command: "extension-reloading",
          })
          .catch(() => {}),
      ),
    );
  },
  onReload: () => {
    chrome.runtime.reload();
  },
});

async function getManagerLimits(
  localUrl: string,
  token: string,
  forceRefresh = false,
): Promise<TranslationLimits> {
  return capabilitiesCache.get(localUrl, token, forceRefresh);
}

async function runManagerRequest<T>(
  localUrl: string,
  execute: () => Promise<T>,
  stream?: { foreground: boolean; signal: AbortSignal },
  tabId?: number,
): Promise<T> {
  reloadGuard.beginRequest(tabId);
  try {
    return await executeManagerCall({
      gate: streamGate,
      stream,
      onUnpaired: async () => {
        await clearManagerToken();
        routeLabels.clear();
        capabilitiesCache.invalidate();
      },
      probeUpdating: async () => {
        const h = await probeManagerHealth(localUrl);
        return h.reachable && !h.ok;
      },
      execute,
    });
  } finally {
    reloadGuard.endRequest(tabId);
  }
}

function rememberRoutes(routes: ManagerRoute[] | undefined) {
  if (!routes) return;
  routeLabels.clear();
  for (const r of routes) routeLabels.set(r.id, r);
}

function withRouteLabel(event: StreamEvent): StreamEvent {
  if (event.type !== "segment" || !event.route_id || event.route_label) {
    return event;
  }
  const label = routeLabels.get(event.route_id)?.label;
  return label ? { ...event, route_label: label } : event;
}

async function observeManagerBundleVersion(observed?: string) {
  if (!observed) return;
  if (baselineBundleVersion === null) {
    const stored = await chrome.storage.local.get(AUTH_KEY);
    const prev = stored[AUTH_KEY]?.bundleVersion;
    baselineBundleVersion = prev || observed;
    if (!prev && stored[AUTH_KEY]?.token) {
      await chrome.storage.local.set({
        [AUTH_KEY]: { ...stored[AUTH_KEY], bundleVersion: observed },
      });
    }
    if (prev && prev !== observed) {
      await chrome.storage.local.set({
        [AUTH_KEY]: { ...stored[AUTH_KEY], bundleVersion: observed },
      });
      reloadGuard.requestReload();
    }
    return;
  }
  if (observed !== baselineBundleVersion) {
    baselineBundleVersion = observed;
    const stored = await chrome.storage.local.get(AUTH_KEY);
    if (stored[AUTH_KEY]) {
      await chrome.storage.local.set({
        [AUTH_KEY]: { ...stored[AUTH_KEY], bundleVersion: observed },
      });
    }
    reloadGuard.requestReload();
  }
}

async function effectiveConfigForDomain(
  base: Config,
  domain: string,
): Promise<{
  config: Config;
  rule?: SiteRule;
}> {
  const d = await chrome.storage.local.get(["sites", "site.rules"]);
  const rules = normalizeSiteRules(d.sites, d["site.rules"]);
  const rule = rules[domain];
  if (!rule) return { config: base };
  return {
    config: {
      ...base,
      ...(rule.display ? { mode: rule.display } : {}),
      ...(rule.targetLang
        ? { targetLang: normalizeLang(rule.targetLang) }
        : {}),
    },
    rule,
  };
}

const activeJobs = new Map<
  string,
  {
    tab: number;
    session: string;
    controller: AbortController;
    trace: Trace;
  }
>();
const activeUiOps = new Map<string, AbortController>();

function cancelTabJobs(tab: number, session?: string, reason = "cancelled") {
  for (const [id, job] of activeJobs) {
    if (job.tab === tab && (!session || job.session === session)) {
      job.controller.abort();
      activeJobs.delete(id);
      record(job.trace, "operation.cancel", { outcome: "cancelled", reason });
    }
  }
}

let settingTail = Promise.resolve();
async function registerSite(url: string, mode: "auto" | "never" | "default") {
  const id = "qingyi-" + (await sha256(url)).slice(0, 20);
  await chrome.scripting
    .unregisterContentScripts({ ids: [id, id + "-shadow"] })
    .catch(() => {});
  if (
    mode === "auto" &&
    (await chrome.permissions.contains({ origins: [url + "/*"] }))
  ) {
    await chrome.scripting.registerContentScripts([
      {
        id: id + "-shadow",
        matches: [url + "/*"],
        js: ["shadow-hook.js"],
        allFrames: true,
        runAt: "document_start",
        world: "MAIN",
        persistAcrossSessions: true,
      },
      {
        id,
        matches: [url + "/*"],
        js: ["content.js"],
        allFrames: true,
        runAt: "document_idle",
        persistAcrossSessions: true,
      },
    ]);
  }
}

async function handleLookup(m: any, s: chrome.runtime.MessageSender) {
  const trusted = own(s);
  const dom = senderOrigin(s);
  requireValue((dom && s.tab?.id !== undefined) || trusted, "WEB_PAGE_REQUIRED");
  requireValue(validTrace(m.trace), "INVALID_TRACE");

  const base = await config();
  const domain =
    trusted && typeof m.domain === "string" && m.domain
      ? m.domain
      : dom || "https://qingyi.local";
  const { config: c, rule } = await effectiveConfigForDomain(base, domain);
  const sourceLang = normalizeLang(
    rule?.sourceLang ||
      (/^[a-z_-]{1,20}$/i.test(m.sourceLang || "") ? m.sourceLang : "auto"),
  );
  const targetLang = normalizeLang(m.targetLang || c.targetLang || "zh-CN");
  const token = await readManagerToken();
  const limits = await getManagerLimits(c.localUrl, token);

  requireValue(
    Array.isArray(m.sources) &&
      m.sources.length > 0 &&
      m.sources.length <= 512 &&
      m.sources.every(
        (v: unknown) => typeof v === "string" && unicodeLength(v) > 0,
      ),
    "BATCH_LIMIT",
  );
  const rawSources = m.sources as string[];
  const t = m.trace as Trace;

  const tabId = s.tab?.id ?? 0;
  const start = performance.now();
  record(t, "cache.start", { outcome: "started", items: rawSources.length });
  const lookupAbort = new AbortController();
  try {
    // Oversized segments cannot hit cache directly and would be rejected by C4; report them as miss.
    const translations: (string | null)[] = new Array(rawSources.length).fill(null);
    const sources: string[] = new Array(rawSources.length).fill("miss");
    const lookupEntries: { origIdx: number; source: string }[] = [];
    for (let i = 0; i < rawSources.length; i++) {
      if (unicodeLength(rawSources[i]) <= limits.max_segment_chars) {
        lookupEntries.push({ origIdx: i, source: rawSources[i] });
      }
    }
    let hits = 0;
    let runtimeState = "ready";
    let extVersion: string | undefined;
    const chunks = chunkSegmentsByLimits(lookupEntries, limits);
    const foreground = tabId ? await isTabActive(tabId) : true;
    for (const chunk of chunks) {
      await lookupGate.acquire(foreground, lookupAbort.signal);
      let res;
      try {
        res = await runManagerRequest(
          c.localUrl,
          () =>
            lookupManagerBatch(
              c.localUrl,
              token,
              {
                items: chunk.map((entry) => ({
                  source: entry.source,
                  source_lang: sourceLang,
                  target_lang: targetLang,
                  domain,
                })),
                routing: rule?.routing,
                model: rule?.model,
                warmup: m.warmup !== false,
              },
              t,
              fetch,
              { signal: lookupAbort.signal },
            ),
          undefined,
          tabId || undefined,
        );
      } finally {
        lookupGate.release();
      }
      if (res.extension_version) extVersion = res.extension_version;
      runtimeState = res.runtime_state || runtimeState;
      hits += res.hits || 0;
      chunk.forEach((entry, idx) => {
        translations[entry.origIdx] = res.translations?.[idx] ?? null;
        sources[entry.origIdx] = res.sources?.[idx] ?? "miss";
      });
    }
    void observeManagerBundleVersion(extVersion);
    record(t, "cache.end", {
      outcome: "success",
      items: rawSources.length,
      hits,
      durationMs: performance.now() - start,
    });
    return {
      translations,
      sources,
      hits,
      runtime_state: runtimeState,
      ...(extVersion ? { extension_version: extVersion } : {}),
    };
  } catch (err) {
    const code = err instanceof Error ? err.message : "MANAGER_OFFLINE";
    record(t, "cache.end", {
      outcome: "failed",
      reason: code,
      durationMs: performance.now() - start,
    });
    throw err;
  }
}

async function handleTranslateStream(m: any, s: chrome.runtime.MessageSender) {
  const trusted = own(s);
  const dom = senderOrigin(s);
  const tabId = s.tab?.id ?? 0;
  const frameId = s.frameId || 0;
  requireValue((dom && tabId > 0) || trusted, "WEB_PAGE_REQUIRED");
  requireValue(validTrace(m.trace), "INVALID_TRACE");

  const base = await config();
  const domain =
    trusted && typeof m.domain === "string" && m.domain
      ? m.domain
      : dom || "https://qingyi.local";
  const { config: c, rule } = await effectiveConfigForDomain(base, domain);
  const sourceLang = normalizeLang(
    rule?.sourceLang ||
      (/^[a-z_-]{1,20}$/i.test(m.sourceLang || "") ? m.sourceLang : "auto"),
  );
  const targetLang = normalizeLang(m.targetLang || c.targetLang || "zh-CN");
  const token = await readManagerToken();
  const limits = await getManagerLimits(c.localUrl, token);

  requireValue(
    Array.isArray(m.segments) &&
      m.segments.length > 0 &&
      m.segments.length <= limits.max_segments,
    "translation_too_many_segments",
  );

  const t = m.trace as Trace;
  const streamId = String(m.streamId || crypto.randomUUID());
  const tabForeground = tabId ? await isTabActive(tabId) : true;

  const rawSegments: StreamSegmentInput[] = m.segments.map((seg: any) => {
    const rawPrio = Number.isInteger(seg.priority) ? seg.priority : 2;
    const priority =
      rawPrio === 0 ? (tabForeground ? 0 : 3) : tabForeground ? rawPrio : 3;
    return {
      index: Number(seg.index),
      source: String(seg.source),
      priority,
    };
  });

  // Split any segment exceeding C4 max_segment_chars before sending so the whole batch isn't rejected (E-15).
  const { expanded, mapping } = splitOversizedSegments(
    rawSegments,
    limits.max_segment_chars,
  );
  const partialState = new Map<
    number,
    { total: number; parts: (string | undefined)[]; failed?: string; lastEv?: StreamEvent }
  >();
  for (const mapEntry of mapping) {
    if (mapEntry.totalParts > 1 && !partialState.has(mapEntry.origIndex)) {
      partialState.set(mapEntry.origIndex, {
        total: mapEntry.totalParts,
        parts: new Array(mapEntry.totalParts),
      });
    }
  }
  const batches = chunkSegmentsByLimits(expanded, limits);

  const jobId = crypto.randomUUID();
  const controller = new AbortController();
  activeJobs.set(jobId, {
    tab: tabId,
    session: t.sessionId || "",
    controller,
    trace: t,
  });

  const forwarder = createTabEventForwarder<StreamEvent>({
    sendToTab: async (event) => {
      if (tabId > 0) {
        await chrome.tabs.sendMessage(
          tabId,
          { type: "STREAM_EVENT", streamId, event: withRouteLabel(event) },
          { frameId },
        );
      }
    },
    onAbortUpstream: () => {
      controller.abort();
    },
    maxConsecutiveFailures: 2,
  });

  const emitToTab = (event: StreamEvent) => {
    void forwarder.send(event);
  };

  const start = performance.now();
  record(t, "batch.translate.start", {
    outcome: "started",
    items: rawSegments.length,
  });

  // Track real segment outcomes across split batches so terminal events are never falsified as failed:0.
  let totalCompleted = 0;
  let totalFailed = 0;
  let seenCancelled = false;
  let terminalReason: string | undefined;
  let sawBackendTerminal = false;
  const seenOrigSuccess = new Set<number>();
  const seenOrigFailed = new Set<number>();

  try {
    await runManagerRequest(
      c.localUrl,
      async () => {
        for (let b = 0; b < batches.length; b++) {
          if (controller.signal.aborted || forwarder.isAborted()) {
            seenCancelled = true;
            break;
          }
          const batch = batches[b];
          const batchStreamId = b === 0 ? streamId : `${streamId}-${b}`;
          const origToLocalIndex = new Map<number, number>();
          batch.forEach((seg, localIdx) => {
            const mapEntry = mapping[seg.index];
            if (mapEntry) {
              origToLocalIndex.set(mapEntry.origIndex, localIdx);
            }
          });
          tabStreamRegistry.register(
            tabId,
            streamId,
            batchStreamId,
            origToLocalIndex,
          );
          let batchSawTerminal = false;
          await streamManagerTranslate(
            c.localUrl,
            token,
            {
              segments: batch,
              source_lang: sourceLang,
              target_lang: targetLang,
              domain,
              routing: rule?.routing,
              model: rule?.model,
              tab_id: tabId || undefined,
              session_id: t.sessionId || undefined,
              stream_id: batchStreamId,
            },
            t,
            controller.signal,
            (event) => {
              if (event.type === "stage") {
                emitToTab(event);
                return;
              }
              if (event.type === "done") {
                batchSawTerminal = true;
                sawBackendTerminal = true;
                totalCompleted += event.completed ?? 0;
                totalFailed += event.failed ?? 0;
                if (event.cancelled) seenCancelled = true;
                return;
              }
              if (event.type === "cancelled") {
                batchSawTerminal = true;
                sawBackendTerminal = true;
                seenCancelled = true;
                terminalReason = event.reason || terminalReason;
                totalCompleted += event.completed ?? 0;
                totalFailed += event.failed ?? 0;
                return;
              }
              if (event.type === "failed") {
                batchSawTerminal = true;
                sawBackendTerminal = true;
                terminalReason = event.error || terminalReason;
                totalCompleted += event.completed ?? 0;
                totalFailed += event.failed ?? 0;
                return;
              }
              const mapEntry = mapping[event.index];
              if (!mapEntry) return;
              if (mapEntry.totalParts === 1) {
                if (event.translation) {
                  seenOrigSuccess.add(mapEntry.origIndex);
                } else {
                  seenOrigFailed.add(mapEntry.origIndex);
                }
                emitToTab({ ...event, index: mapEntry.origIndex });
                return;
              }
              const st = partialState.get(mapEntry.origIndex);
              if (!st || st.failed) return;
              if (!event.translation) {
                st.failed = event.error || "translation_failed";
                seenOrigFailed.add(mapEntry.origIndex);
                emitToTab({
                  ...event,
                  index: mapEntry.origIndex,
                  translation: undefined,
                  error: st.failed,
                });
                return;
              }
              st.parts[mapEntry.partIndex] = event.translation;
              st.lastEv = event;
              if (st.parts.every((p) => typeof p === "string")) {
                seenOrigSuccess.add(mapEntry.origIndex);
                emitToTab({
                  ...event,
                  index: mapEntry.origIndex,
                  translation: st.parts.join(""),
                });
              }
            },
          );
          if (!batchSawTerminal) {
            // Backend closed without explicit terminal frame; account using observed segments.
            for (const seg of batch) {
              const mapEntry = mapping[seg.index];
              if (
                mapEntry &&
                !seenOrigSuccess.has(mapEntry.origIndex) &&
                !seenOrigFailed.has(mapEntry.origIndex)
              ) {
                seenOrigFailed.add(mapEntry.origIndex);
              }
            }
          }
        }
        const finalCompleted = sawBackendTerminal
          ? totalCompleted
          : seenOrigSuccess.size;
        const finalFailed = sawBackendTerminal
          ? Math.max(totalFailed, seenOrigFailed.size)
          : seenOrigFailed.size;
        if (seenCancelled) {
          emitToTab({
            type: "cancelled",
            completed: finalCompleted,
            failed: finalFailed,
            reason: terminalReason,
          });
        } else if (terminalReason && finalCompleted === 0 && finalFailed > 0) {
          emitToTab({
            type: "failed",
            completed: finalCompleted,
            failed: finalFailed,
            error: terminalReason,
          });
        } else {
          emitToTab({
            type: "done",
            completed: finalCompleted,
            failed: finalFailed,
          });
        }
        await forwarder.flush();
      },
      { foreground: tabForeground, signal: controller.signal },
      tabId || undefined,
    );
    record(childTrace(t), "batch.complete", {
      outcome: seenCancelled ? "cancelled" : "success",
      items: rawSegments.length,
      durationMs: performance.now() - start,
    });
    return { ok: true, streamId };
  } catch (err) {
    const code = err instanceof Error ? err.message : "TRANSLATION_FAILED";
    record(childTrace(t), "batch.complete", {
      outcome: code === "CANCELLED" ? "cancelled" : "failed",
      reason: code,
      items: rawSegments.length,
      durationMs: performance.now() - start,
    });
    throw err;
  } finally {
    tabStreamRegistry.unregister(tabId, streamId);
    activeJobs.delete(jobId);
  }
}

async function handleReprioritize(m: any, s: chrome.runtime.MessageSender) {
  const tabId = s.tab?.id ?? 0;
  requireValue((senderOrigin(s) && tabId > 0) || own(s), "WEB_PAGE_REQUIRED");
  requireValue(validTrace(m.trace), "INVALID_TRACE");
  requireValue(
    typeof m.streamId === "string" &&
      /^[A-Za-z0-9-]{1,64}$/.test(m.streamId) &&
      Array.isArray(m.updates) &&
      m.updates.length > 0 &&
      m.updates.length <= 256 &&
      m.updates.every(
        (u: any) => Number.isInteger(u?.index) && Number.isInteger(u?.priority),
      ),
    "BATCH_LIMIT",
  );
  const { config: c } = await effectiveConfigForDomain(
    await config(),
    senderOrigin(s) || "https://qingyi.local",
  );
  const tabForeground = tabId ? await isTabActive(tabId) : true;
  const normalizedUpdates = m.updates.map((u: any) => ({
    index: u.index,
    priority: tabForeground ? Math.min(3, Math.max(0, u.priority)) : 3,
  }));
  const targets = tabStreamRegistry.resolveTargets(
    tabId,
    m.streamId,
    normalizedUpdates,
  );
  const token = await readManagerToken();
  await runManagerRequest(
    c.localUrl,
    async () => {
      const results = await Promise.allSettled(
        targets.map((target) =>
          updateManagerStreamPriority(
            c.localUrl,
            token,
            target.batchStreamId,
            target.updates,
            m.trace as Trace,
          ),
        ),
      );
      if (results.length > 0 && results.every((r) => r.status === "rejected")) {
        const firstErr = results[0];
        if (firstErr.status === "rejected") throw firstErr.reason;
      }
    },
    undefined,
    tabId || undefined,
  );
  return {};
}

async function handleTranslateBatch(m: any, s: chrome.runtime.MessageSender) {
  const trusted = own(s);
  const dom = senderOrigin(s);
  requireValue((dom && s.tab?.id !== undefined) || trusted, "WEB_PAGE_REQUIRED");
  requireValue(validTrace(m.trace), "INVALID_TRACE");

  const base = await config();
  const domain =
    trusted && typeof m.domain === "string" && m.domain
      ? m.domain
      : dom || "https://qingyi.local";
  const { config: c, rule } = await effectiveConfigForDomain(base, domain);
  const sourceLang = normalizeLang(m.sourceLang || rule?.sourceLang || "auto");
  const targetLang = normalizeLang(m.targetLang || c.targetLang || "zh-CN");
  const token = await readManagerToken();
  const limits = await getManagerLimits(c.localUrl, token);

  requireValue(
    Array.isArray(m.sources) &&
      m.sources.length > 0 &&
      m.sources.length <= Math.min(64, limits.max_segments),
    "translation_too_many_segments",
  );
  const t = m.trace as Trace;
  const controller = new AbortController();
  if (trusted && typeof m.opId === "string") activeUiOps.set(m.opId, controller);

  const sources: string[] = m.sources;
  const translations: (string | null)[] = new Array(sources.length).fill(null);
  const channels: ("local" | "cloud" | "cache")[] = new Array(
    sources.length,
  ).fill("cache");
  const sourceKinds: (string | undefined)[] = new Array(sources.length);
  const errors: (string | undefined)[] = new Array(sources.length);
  const routes: ({ id: string; label?: string; model?: string } | null)[] =
    new Array(sources.length).fill(null);
  const prio = Number.isInteger(m.priority) ? m.priority : 0;

  const rawSegments: StreamSegmentInput[] = sources.map((source, index) => ({
    index,
    source: String(source),
    priority: prio,
  }));
  const { expanded, mapping } = splitOversizedSegments(
    rawSegments,
    limits.max_segment_chars,
  );
  const partTranslations = new Map<number, (string | undefined)[]>();
  for (const entry of mapping) {
    if (entry.totalParts > 1 && !partTranslations.has(entry.origIndex)) {
      partTranslations.set(entry.origIndex, new Array(entry.totalParts));
    }
  }
  const batches = chunkSegmentsByLimits(expanded, limits);
  const foreground = s.tab?.id ? await isTabActive(s.tab.id) : true;

  try {
    await runManagerRequest(
      c.localUrl,
      async () => {
        for (const batch of batches) {
          await streamManagerTranslate(
            c.localUrl,
            token,
            {
              segments: batch,
              source_lang: sourceLang,
              target_lang: targetLang,
              domain,
              routing: rule?.routing,
              model: rule?.model,
            },
            t,
            controller.signal,
            (ev) => {
              if (ev.type !== "segment") return;
              const entry = mapping[ev.index];
              if (!entry) return;
              const oi = entry.origIndex;
              if (ev.translation) {
                if (entry.totalParts === 1) {
                  translations[oi] = ev.translation;
                } else {
                  const arr = partTranslations.get(oi)!;
                  arr[entry.partIndex] = ev.translation;
                  if (arr.every((p) => typeof p === "string")) {
                    translations[oi] = arr.join("");
                  }
                }
                channels[oi] = ev.channel || "local";
                if (ev.source_kind) sourceKinds[oi] = ev.source_kind;
                if (ev.route_id) {
                  routes[oi] = {
                    id: ev.route_id,
                    label: routeLabels.get(ev.route_id)?.label,
                    model: ev.model,
                  };
                }
              } else {
                errors[oi] = ev.error || "translation_failed";
                translations[oi] = null;
              }
            },
          );
        }
      },
      { foreground, signal: controller.signal },
      s.tab?.id || undefined,
    );
    if (!translations.some((v) => v !== null)) {
      throw new Error(errors.find(Boolean) || "translation_failed");
    }
    return { translations, channels, sourceKinds, routes, errors, trace: t };
  } finally {
    if (trusted && typeof m.opId === "string") activeUiOps.delete(m.opId);
  }
}

async function handle(m: any, s: chrome.runtime.MessageSender): Promise<any> {
  await ready;
  requireValue(s.id === chrome.runtime.id, "INVALID_SENDER");
  const trusted = own(s);

  switch (m.type) {
    case "PUBLIC": {
      const base = await config();
      const dom =
        trusted && typeof m.domain === "string" && m.domain
          ? m.domain
          : senderOrigin(s);
      const data = await chrome.storage.local.get([
        "sites",
        "site.rules",
        "ui.progressVisible",
        "ui.theme",
        "ui.position",
        "ui.locale",
        "ui.translationStyle",
      ]);
      const rules = normalizeSiteRules(data.sites, data["site.rules"]);
      const siteRule = rules[dom];
      const { config: c } = await effectiveConfigForDomain(base, dom);
      return {
        ...publicConfig(c),
        auto: siteRule?.mode === "auto",
        never: siteRule?.mode === "never",
        siteRule: siteRule || null,
        progressVisible: data["ui.progressVisible"] !== false,
        theme: data["ui.theme"] || "system",
        position: data["ui.position"],
        locale: data["ui.locale"] || "",
        translationStyle: data["ui.translationStyle"] || null,
        routing: lastRouting,
        routeFingerprint: computeRouteFingerprint(),
      };
    }
    case "TRACE":
      requireValue(validTrace(m.trace), "INVALID_TRACE");
      record(m.trace, m.event, { ...sanitizeTrace(m.fields || {}) });
      return {};
    case "TRACE_BATCH": {
      if (Array.isArray(m.events) && m.events.length <= 256) {
        const cleaned = m.events
          .filter(
            (item: any) =>
              validTrace(item?.trace) && typeof item?.event === "string",
          )
          .map((item: any) => ({
            trace: item.trace as Trace,
            event: String(item.event).slice(0, 80),
            fields: sanitizeTrace(item.fields || {}),
          }));
        traces.recordBatch(cleaned);
      }
      return {};
    }
    case "LOOKUP":
      return handleLookup(m, s);
    case "TRANSLATE_STREAM":
      return handleTranslateStream(m, s);
    case "REPRIORITIZE":
      return handleReprioritize(m, s);
    case "TRANSLATE":
      return handleTranslateBatch(m, s);
    case "SAVE_REVISION": {
      const dom = senderOrigin(s);
      requireValue(
        (dom && s.tab?.id !== undefined) || trusted,
        "WEB_PAGE_REQUIRED",
      );
      const t = validTrace(m.trace) ? m.trace : newTrace();
      const base = await config();
      const token = await readManagerToken();
      return runManagerRequest(
        base.localUrl,
        () =>
          saveRevisionToManager(
            base.localUrl,
            token,
            {
              source: String(m.source || ""),
              translation: String(m.translation || ""),
              domain:
                trusted && typeof m.domain === "string" && m.domain
                  ? m.domain
                  : dom || "*",
              source_lang: normalizeLang(m.sourceLang || "auto"),
              target_lang: normalizeLang(
                m.targetLang || base.targetLang || "zh-CN",
              ),
            },
            t,
          ),
        undefined,
        s.tab?.id || undefined,
      );
    }
    case "CANCEL":
      if (s.tab?.id !== undefined) cancelTabJobs(s.tab.id, m.session);
      return {};
    case "OPEN_SETTINGS": {
      const hash =
        typeof m.section === "string" && m.section ? "#" + m.section : "";
      await chrome.tabs.create({
        url: chrome.runtime.getURL("options.html") + hash,
        ...(s.tab?.windowId !== undefined ? { windowId: s.tab.windowId } : {}),
        active: true,
      });
      return {};
    }
    case "OPEN_MANAGER": {
      const base = await config();
      const token = await readManagerToken();
      return showManagerDesktopOrWeb(
        base.localUrl,
        token,
        typeof m.route === "string" ? m.route : "",
      );
    }
    case "POSITION":
      requireValue(
        Number.isFinite(m.x) &&
          Number.isFinite(m.y) &&
          m.x >= 0 &&
          m.x <= 1 &&
          m.y >= 0 &&
          m.y <= 1,
        "INVALID_POSITION",
      );
      return chrome.storage.local.set({ "ui.position": { x: m.x, y: m.y } });
  }

  requireValue(trusted, "OPTIONS_PAGE_REQUIRED");
  if (m.type === "CANCEL_OP") {
    if (typeof m.opId === "string") {
      activeUiOps.get(m.opId)?.abort();
      activeUiOps.delete(m.opId);
    }
    return { cancelled: true };
  }

  if (m.type === "TRACE_READ") {
    const page = await traces.readPage(
      m.traceId || undefined,
      m.batchId || undefined,
      m.limit === undefined
        ? undefined
        : Math.max(1, Math.min(200, Number(m.limit) || 200)),
      Math.max(0, Number(m.offset) || 0),
    );
    return {
      events: page.events,
      hasMore: page.hasMore,
      stats: { ...traces.stats(), ...traceSink.stats() },
    };
  }

  const t = validTrace(m.trace) ? m.trace : newTrace();
  record(t, "operation.start", { outcome: "started", resourceId: m.type });
  try {
    let result: any;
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
        result = {
          ...publicConfig(await config()),
          paired: Boolean(authEntry?.token),
          ...publicStored,
          siteRules: normalizeSiteRules(stored.sites, stored["site.rules"]),
        };
        break;
      }
      case "MANAGER_STATUS": {
        const base = configFrom(m.config || {}, await config());
        const token = await readManagerToken();
        const health = await probeManagerHealth(base.localUrl);
        void observeManagerBundleVersion(health.extensionVersion);
        if (!health.reachable) {
          result = {
            reachable: false,
            updating: false,
            paired: Boolean(token),
          };
          break;
        }
        if (!health.ok) {
          result = {
            reachable: true,
            updating: true,
            paired: Boolean(token),
            managerVersion: health.version,
          };
          break;
        }
        const healthCompat = checkApiCompatibility(
          health.apiVersion,
          health.minClientApiVersion,
        );
        if (!healthCompat.compatible) {
          result = {
            reachable: true,
            updating: false,
            paired: Boolean(token),
            managerVersion: health.version,
            apiVersion: health.apiVersion,
            compatible: false,
            incompatibleReason: healthCompat.reason,
          };
          break;
        }
        if (!token) {
          result = {
            reachable: true,
            updating: false,
            paired: false,
            managerVersion: health.version,
            apiVersion: health.apiVersion,
            compatible: true,
          };
          break;
        }
        try {
          const hb = await sendManagerHeartbeat(
            base.localUrl,
            token,
            chrome.runtime.getManifest().version,
          );
          void observeManagerBundleVersion(hb.extension_version);
          rememberRoutes(hb.routes);
          lastRouting = hb.routing || lastRouting;
          capabilitiesCache.invalidate();
          void getManagerLimits(base.localUrl, token, true);
          const hbCompat = checkApiCompatibility(
            hb.api_version ?? health.apiVersion,
            hb.min_client_api_version ?? health.minClientApiVersion,
          );
          result = {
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
            await clearManagerToken();
            routeLabels.clear();
            capabilitiesCache.invalidate();
            result = {
              reachable: true,
              updating: false,
              paired: false,
              managerVersion: health.version,
              apiVersion: health.apiVersion,
            };
          } else {
            // Non-auth heartbeat errors keep paired=true and report connectionError (E-07).
            result = {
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
        break;
      }
      case "UNPAIR": {
        await clearManagerToken();
        routeLabels.clear();
        capabilitiesCache.invalidate();
        result = { unpaired: true };
        break;
      }
      case "PAIR_REQUEST": {
        const base = configFrom(m.config || {}, await config());
        // Do not persist localUrl until pairing is approved (E-06).
        result = await requestManagerPairing(
          base.localUrl,
          chrome.runtime.id,
          chrome.runtime.getManifest().version,
        );
        break;
      }
      case "PAIR_CANCEL": {
        if (typeof m.requestId === "string" && m.requestId.trim()) {
          pairingCancelTracker.cancel(m.requestId);
        }
        result = { cancelled: true };
        break;
      }
      case "PAIR_POLL": {
        const requestId = String(m.requestId || "").trim();
        if (pairingCancelTracker.isCancelled(requestId)) {
          result = { status: "cancelled" };
          break;
        }
        const base = m.config?.localUrl
          ? configFrom(m.config, await config())
          : await config();
        const poll = await pollManagerPairing(base.localUrl, requestId);
        // Re-check cancellation after awaiting network so late approved responses are dropped (E-06).
        if (pairingCancelTracker.isCancelled(requestId)) {
          result = { status: "cancelled" };
          break;
        }
        if (poll.status === "approved" && poll.token) {
          await chrome.storage.local.set({ [CONFIG_KEY]: base });
          await saveManagerToken(poll.token, poll.extensionVersion);
          baselineBundleVersion =
            poll.extensionVersion || baselineBundleVersion;
          pairingCancelTracker.clear(requestId);
          capabilitiesCache.invalidate();
          void getManagerLimits(base.localUrl, poll.token, true);
        }
        result = poll;
        break;
      }
      case "SAVE": {
        const run = settingTail
          .catch(() => {})
          .then(async () => {
            const prev = await config();
            const c = configFrom(m.config, prev);
            await chrome.storage.local.set({ [CONFIG_KEY]: c });
            return publicConfig(c);
          });
        settingTail = run.then(() => {});
        result = await run;
        break;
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
        if (typeof m.locale === "string") void menus();
        result = { saved: true };
        break;
      }
      case "DISPLAY":
        await chrome.storage.local.set({ "ui.progressVisible": !!m.visible });
        result = { saved: true };
        break;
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
        result = { sites, siteRules: rules };
        break;
      }
      case "REMOVE_SITE": {
        const stored = await chrome.storage.local.get(["sites", "site.rules"]);
        const sites = { ...stored.sites };
        const rules = normalizeSiteRules(stored.sites, stored["site.rules"]);
        delete sites[m.origin];
        delete rules[m.origin];
        await chrome.storage.local.set({ sites, "site.rules": rules });
        await registerSite(m.origin, "default");
        result = { sites, siteRules: rules };
        break;
      }
      case "LEGACY_CACHE_STATUS":
        result = await inspectLegacyBrowserCache();
        break;
      case "LEGACY_CACHE_CLEAR":
        result = await clearLegacyBrowserCache();
        break;
      case "TRACE_CLEAR":
        await traces.clear();
        result = { cleared: true };
        break;
      default:
        throw Error("UNKNOWN_OPERATION");
    }
    record(t, "operation.end", { outcome: "success", resourceId: m.type });
    return result;
  } catch (e) {
    record(t, "operation.end", {
      outcome: "failed",
      resourceId: m.type,
      reason:
        e instanceof Error && /^[A-Z0-9_]+$/.test(e.message)
          ? e.message
          : "OPERATION_FAILED",
    });
    throw e;
  }
}

chrome.runtime.onMessage.addListener((m, s, respond) => {
  if (m?.target) return;
  void handle(m, s).then(
    (data) => respond({ ok: true, data }),
    (e) => respond({ ok: false, error: e.message || "FAILED" }),
  );
  return true;
});

// Switching tabs lowers priority to background (3) without cancelling queued work (ADR 0006).
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const previousTabId = activeTabTracker.setActive(windowId, tabId);
  if (previousTabId !== undefined && previousTabId !== tabId) {
    void chrome.tabs
      .sendMessage(previousTabId, {
        type: "CONTROL",
        command: "tab-deactivated",
      })
      .catch(() => {});
  }
  void chrome.tabs
    .sendMessage(tabId, { type: "CONTROL", command: "tab-activated" })
    .catch(() => {});
});

chrome.windows?.onFocusChanged?.addListener(() => {
  void refreshActiveTabs();
});

chrome.tabs.onRemoved.addListener((id) => {
  activeTabTracker.removeTab(id);
  tabStreamRegistry.removeTab(id);
  reloadGuard.removeTab(id);
  clearTabActionBadge(id);
  cancelTabJobs(id, undefined, "tab-closed");
});

chrome.webNavigation?.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId === 0) cancelTabJobs(tabId, undefined, "navigation");
});

chrome.webNavigation?.onHistoryStateUpdated.addListener(
  ({ tabId, frameId }) => {
    void chrome.tabs
      .sendMessage(tabId, { type: "CONTROL", command: "route" }, { frameId })
      .catch(() => {});
  },
);

const TAB_BADGE_TIMER_CAP = 100;
const tabBadgeTimers = new Map<number, ReturnType<typeof setTimeout>>();

function clearTabActionBadge(tabId: number) {
  const prev = tabBadgeTimers.get(tabId);
  if (prev !== undefined) {
    clearTimeout(prev);
    tabBadgeTimers.delete(tabId);
  }
}

async function isEnglishUi(): Promise<boolean> {
  try {
    const stored = await chrome.storage.local.get("ui.locale");
    return String(
      stored["ui.locale"] || chrome.i18n?.getUILanguage?.() || "",
    ).startsWith("en");
  } catch {
    return false;
  }
}

async function showTabActionFeedback(tabId: number, feedback: ActionFeedback) {
  if (!chrome.action) return;
  const en = await isEnglishUi();
  const title = en ? feedback.enTitle : feedback.zhTitle;
  const defaultTitle = en ? "Qingyi" : "轻译";
  clearTabActionBadge(tabId);
  if (tabBadgeTimers.size >= TAB_BADGE_TIMER_CAP) {
    const oldest = tabBadgeTimers.keys().next().value;
    if (oldest !== undefined) clearTabActionBadge(oldest);
  }
  void chrome.action
    .setBadgeBackgroundColor({ tabId, color: feedback.badgeColor })
    .catch(() => {});
  void chrome.action
    .setBadgeText({ tabId, text: feedback.badgeText })
    .catch(() => {});
  void chrome.action.setTitle({ tabId, title }).catch(() => {});
  const timer = setTimeout(() => {
    tabBadgeTimers.delete(tabId);
    void chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
    void chrome.action
      .setTitle({ tabId, title: defaultTitle })
      .catch(() => {});
  }, feedback.durationMs);
  tabBadgeTimers.set(tabId, timer);
}

chrome.commands.onCommand.addListener((command) => {
  void (async () => {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (!tab?.id) return;
    try {
      if (command === "translate-page") {
        await activate(tab.id, "translate", (await config()).mode, {
          userInitiated: true,
        });
      } else if (command === "toggle-mode") {
        await activate(tab.id, "toggle-mode", undefined, {
          userInitiated: true,
        });
      } else if (command === "restore-original") {
        await activate(tab.id, "original", undefined, {
          userInitiated: true,
        });
      } else if (command === "translate-selection") {
        await activate(tab.id, "translate-selection", undefined, {
          userInitiated: true,
        });
      }
    } catch (e) {
      await showTabActionFeedback(tab.id, classifyActivationError(e, tab.url));
    }
  })();
});

async function activate(
  tab: number,
  command: string,
  mode?: string,
  opts?: { userInitiated?: boolean },
) {
  const trace = newTrace();
  record(trace, "control.start", { outcome: "started", resourceId: command });
  let tempNeverSiteOverride = false;
  try {
    const tabInfo = await chrome.tabs.get(tab).catch(() => undefined);
    if (tabInfo?.url?.startsWith("file:")) {
      const allowed = await chrome.extension
        ?.isAllowedFileSchemeAccess?.()
        .catch(() => false);
      if (!allowed) {
        await chrome.tabs.create({
          url: chrome.runtime.getURL("options.html#reading-file-access"),
          active: true,
        });
        throw new Error("FILE_ACCESS_REQUIRED");
      }
    } else if (tabInfo?.url && !isInjectablePageUrl(tabInfo.url)) {
      throw new Error("WEB_PAGE_REQUIRED");
    }
    if (tabInfo?.url && /^https?:/.test(tabInfo.url)) {
      const dom = new URL(tabInfo.url).origin;
      const d = await chrome.storage.local.get(["sites", "site.rules"]);
      const rules = normalizeSiteRules(d.sites, d["site.rules"]);
      if (rules[dom]?.mode === "never" && command === "translate") {
        if (!shouldAllowNeverSiteTranslate(opts)) {
          return;
        }
        tempNeverSiteOverride = true;
      }
    }
    await chrome.scripting.executeScript({
      target: { tabId: tab, frameIds: [0] },
      files: ["shadow-hook.js"],
      world: "MAIN",
    });
    await chrome.scripting.executeScript({
      target: { tabId: tab, frameIds: [0] },
      files: ["content.js"],
    });
    await chrome.scripting
      .executeScript({
        target: { tabId: tab, allFrames: true },
        files: ["content.js"],
      })
      .catch(() => {});
    const response = await chrome.tabs.sendMessage(
      tab,
      { type: "CONTROL", command, mode, trace },
      { frameId: 0 },
    );
    if (tempNeverSiteOverride) {
      await showTabActionFeedback(tab, buildTempNeverSiteFeedback());
      void chrome.tabs
        .sendMessage(
          tab,
          { type: "CONTROL", command: "notify-temp-never" },
          { frameId: 0 },
        )
        .catch(() => {});
    }
    const frames = await chrome.webNavigation
      .getAllFrames({ tabId: tab })
      .catch(() => []);
    for (const frame of frames || []) {
      if (frame.frameId) {
        void chrome.tabs
          .sendMessage(
            tab,
            { type: "CONTROL", command, mode, trace },
            { frameId: frame.frameId },
          )
          .catch(() => {});
      }
    }
    record(trace, "control.end", {
      outcome: response?.ok ? "success" : "failed",
      resourceId: command,
    });
    requireValue(response?.ok, "PAGE_CONTROL_FAILED");
  } catch (e) {
    record(trace, "control.end", {
      outcome: "failed",
      resourceId: command,
      reason:
        e instanceof Error && /^[A-Z0-9_]+$/.test(e.message)
          ? e.message
          : "PAGE_CONTROL_FAILED",
    });
    throw e;
  }
}

async function menus() {
  const version = chrome.runtime.getManifest().version;
  const stored = await chrome.storage.local.get("ui.locale");
  const en = String(
    stored["ui.locale"] || chrome.i18n?.getUILanguage?.() || "",
  ).startsWith("en");

  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: "qy",
    title: en ? `Qingyi ${version}` : `轻译 ${version}`,
    contexts: ["page", "selection", "link"],
  });
  chrome.contextMenus.create({
    id: "translate-selection",
    parentId: "qy",
    title: en ? "Translate selected text" : "翻译选中文字",
    contexts: ["selection"],
  });
  for (const [id, zhTitle, enTitle] of [
    ["chinese", "译文模式", "Translated view"],
    ["bilingual", "双语对照", "Bilingual view"],
    ["original", "恢复原文", "Restore original"],
    ["pause", "暂停翻译", "Pause translation"],
  ] as const) {
    chrome.contextMenus.create({
      id,
      parentId: "qy",
      title: en ? enTitle : zhTitle,
      contexts: ["page", "selection", "link"],
    });
  }
  chrome.contextMenus.create({
    id: "sep-tools",
    parentId: "qy",
    type: "separator",
    contexts: ["page", "selection", "link"],
  });
  for (const [id, zhTitle, enTitle] of [
    ["area-select", "框选区域翻译", "Translate selected area"],
    ["edit-translation", "修正此译文", "Edit this translation"],
    ["progress", "显示本页进度", "Show page progress"],
  ] as const) {
    chrome.contextMenus.create({
      id,
      parentId: "qy",
      title: en ? enTitle : zhTitle,
      contexts: ["page", "selection", "link"],
    });
  }
  chrome.contextMenus.create({
    id: "sep-site",
    parentId: "qy",
    type: "separator",
    contexts: ["page", "selection", "link"],
  });
  chrome.contextMenus.create({
    id: "auto",
    parentId: "qy",
    title: en ? "Auto-translate this site" : "此网站自动翻译",
    contexts: ["page", "selection", "link"],
  });
  chrome.contextMenus.create({
    id: "site-menu",
    parentId: "qy",
    title: en ? "This site…" : "本站规则…",
    contexts: ["page", "selection", "link"],
  });
  for (const [id, zhTitle, enTitle] of [
    ["site-never", "永不翻译此网站", "Never translate this site"],
    ["site-article", "切换“只翻译正文”", "Toggle 'Main article only'"],
    ["site-reset", "清除本站特殊规则", "Clear site rule"],
  ] as const) {
    chrome.contextMenus.create({
      id,
      parentId: "site-menu",
      title: en ? enTitle : zhTitle,
      contexts: ["page", "selection", "link"],
    });
  }
  chrome.contextMenus.create({
    id: "open-pdf",
    parentId: "qy",
    title: en ? "Open PDF in Qingyi" : "用轻译打开 PDF",
    contexts: ["link", "page"],
  });
  chrome.contextMenus.create({
    id: "settings",
    parentId: "qy",
    title: en ? "Settings" : "设置",
    contexts: ["page", "selection", "link"],
  });
}

chrome.runtime.onInstalled.addListener(() => {
  void menus();
});

chrome.runtime.onStartup.addListener(() => {
  void menus();
  void refreshActiveTabs();
  void Promise.all([config(), readManagerToken()]).then(async ([c, tok]) => {
    const health = await probeManagerHealth(c.localUrl);
    if (health.extensionVersion) {
      await observeManagerBundleVersion(health.extensionVersion);
    }
    if (health.ok && tok) {
      await sendManagerHeartbeat(
        c.localUrl,
        tok,
        chrome.runtime.getManifest().version,
      )
        .then((hb) => rememberRoutes(hb.routes))
        .catch(() => {});
    }
  });
  void chrome.storage.local.get(["sites", "site.rules"]).then((d) => {
    const rules = normalizeSiteRules(d.sites, d["site.rules"]);
    return Promise.all(
      Object.entries(rules).map(([o, r]) =>
        registerSite(o, r.mode || "default"),
      ),
    );
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void (async () => {
    const action = String(info.menuItemId);
    if (action === "settings") {
      return handle({ type: "OPEN_SETTINGS" }, { id: chrome.runtime.id, tab });
    }
    if (action === "open-pdf") {
      const targetUrl = info.linkUrl || info.pageUrl || tab?.url || "";
      if (targetUrl) {
        await chrome.tabs.create({
          url:
            chrome.runtime.getURL("pdf.html") +
            "?file=" +
            encodeURIComponent(targetUrl),
          active: true,
        });
      }
      return;
    }
    requireValue(tab?.id !== undefined, "WEB_PAGE_REQUIRED");
    const tabUrl = tab!.url || info.pageUrl || "";
    if (tabUrl.startsWith("file:")) {
      const allowed = await chrome.extension
        ?.isAllowedFileSchemeAccess?.()
        .catch(() => false);
      if (!allowed) {
        await chrome.tabs.create({
          url: chrome.runtime.getURL("options.html#reading"),
          active: true,
        });
        return;
      }
    } else {
      requireValue(/^https?:/.test(tabUrl), "WEB_PAGE_REQUIRED");
    }

    if (
      action === "auto" ||
      action === "site-never" ||
      action === "site-article" ||
      action === "site-reset"
    ) {
      requireValue(/^https?:/.test(tabUrl), "WEB_PAGE_REQUIRED");
      const o = new URL(tabUrl).origin;
      const d = await chrome.storage.local.get(["sites", "site.rules"]);
      const sites = { ...(d.sites || {}) };
      const rules = normalizeSiteRules(d.sites, d["site.rules"]);
      if (action === "auto") {
        requireValue(
          await chrome.permissions.request({ origins: [o + "/*"] }),
          "SITE_PERMISSION_REQUIRED",
        );
        const nextAuto = rules[o]?.mode !== "auto";
        if (nextAuto) {
          sites[o] = true;
          rules[o] = { ...rules[o], mode: "auto" };
        } else {
          delete sites[o];
          rules[o] = { ...rules[o], mode: "default" };
        }
        await chrome.storage.local.set({ sites, "site.rules": rules });
        await registerSite(o, nextAuto ? "auto" : "default");
        if (nextAuto)
          await activate(tab!.id!, "translate", (await config()).mode);
      } else if (action === "site-never") {
        delete sites[o];
        rules[o] = { ...rules[o], mode: "never" };
        await chrome.storage.local.set({ sites, "site.rules": rules });
        await registerSite(o, "never");
        await activate(tab!.id!, "original").catch(() => {});
      } else if (action === "site-article") {
        const nextArticle = !rules[o]?.articleOnly;
        rules[o] = { ...rules[o], articleOnly: nextArticle };
        await chrome.storage.local.set({ "site.rules": rules });
        await activate(tab!.id!, "translate", (await config()).mode);
      } else if (action === "site-reset") {
        delete sites[o];
        delete rules[o];
        await chrome.storage.local.set({ sites, "site.rules": rules });
        await registerSite(o, "default");
      }
      return;
    }

    if (action === "chinese" || action === "bilingual") {
      return activate(tab!.id!, "translate", action, { userInitiated: true });
    }
    return activate(tab!.id!, action, undefined, { userInitiated: true });
  })().catch(async (e) => {
    const tabUrl = tab?.url || info.pageUrl || "";
    const feedback = classifyActivationError(e, tabUrl);
    if (tab?.id !== undefined) {
      let delivered = false;
      if (isInjectablePageUrl(tabUrl)) {
        try {
          await chrome.tabs.sendMessage(
            tab.id,
            {
              type: "CONTROL",
              command: "notify-error",
              code: e instanceof Error ? e.message : "FAILED",
            },
            { frameId: 0 },
          );
          delivered = true;
        } catch {
          delivered = false;
        }
      }
      if (!delivered) {
        await showTabActionFeedback(tab.id, feedback);
      }
    }
  });
});
