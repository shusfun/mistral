import {
  AUTH_KEY,
  CONFIG_KEY,
  DEFAULTS,
  configFrom,
  normalizeLang,
  publicConfig,
  requireValue,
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
import { classifyActivationError } from "./action-feedback";
import {
  fetchManagerCapabilities,
  lookupManagerBatch,
  probeManagerHealth,
  saveRevisionToManager,
  showManagerDesktopOrWeb,
  streamManagerTranslate,
  updateManagerStreamPriority,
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
import { handleAdminMessage } from "./background-admin";
import {
  handleContextMenuClick,
  normalizeSiteRules,
  rebuildContextMenus,
  registerSite,
} from "./background-menus";
import {
  activateTab,
  clearTabActionBadge,
  showTabActionFeedback,
} from "./background-ui";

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

function notifyWaking(tabId: number, frameId: number) {
  if (tabId > 0) {
    void chrome.tabs
      .sendMessage(
        tabId,
        { type: "CONTROL", command: "notify-waking" },
        { frameId },
      )
      .catch(() => {});
  }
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
  fetcher: fetchManagerCapabilities, defaultLimits: () => ({ ...DEFAULT_TRANSLATION_LIMITS }),
  onFailure: ({ status, errorCode }) => record(newTrace(), "capabilities.fetch", { outcome: "failed", status, reason: errorCode }),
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
  const frameId = s.frameId || 0;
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
              {
                signal: lookupAbort.signal,
                onWaking: () => notifyWaking(tabId, frameId),
              },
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
    {
      total: number;
      parts: (string | undefined)[];
      failed?: string;
      lastEv?: StreamEvent;
    }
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
            fetch,
            {
              onWaking: () => {
                if (tabId > 0) {
                  void chrome.tabs
                    .sendMessage(
                      tabId,
                      {
                        type: "STREAM_EVENT",
                        streamId,
                        event: {
                          type: "stage",
                          state: "waking",
                          stage: "berth_waking",
                        },
                      },
                      { frameId },
                    )
                    .catch(() => {});
                }
              },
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
  const tabId = s.tab?.id ?? 0;
  const frameId = s.frameId || 0;
  const foreground = tabId ? await isTabActive(tabId) : true;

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
            fetch,
            {
              onWaking: () => notifyWaking(tabId, frameId),
            },
          );
        }
      },
      { foreground, signal: controller.signal },
      tabId || undefined,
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
    const result = await handleAdminMessage(m, {
      getConfig: config,
      readManagerToken,
      saveManagerToken,
      clearManagerToken,
      observeManagerBundleVersion,
      setBaselineBundleVersion: (version) => {
        baselineBundleVersion = version || baselineBundleVersion;
      },
      rememberRoutes,
      clearRoutes: () => routeLabels.clear(),
      setLastRouting: (routing) => {
        lastRouting = routing;
      },
      invalidateCapabilities: () => capabilitiesCache.invalidate(),
      refreshLimits: (localUrl, token) => {
        void getManagerLimits(localUrl, token, true);
      },
      pairingCancelTracker,
      clearTraces: () => traces.clear(),
      enqueueSetting: (fn) => {
        const run = settingTail.catch(() => {}).then(fn);
        settingTail = run.then(
          () => {},
          () => {},
        );
        return run;
      },
    });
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

chrome.commands.onCommand.addListener((command) => {
  void (async () => {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (!tab?.id) return;
    try {
      if (command === "translate-page") {
        await activateTab(
          tab.id,
          "translate",
          (await config()).mode,
          { userInitiated: true },
          record,
        );
      } else if (command === "toggle-mode") {
        await activateTab(
          tab.id,
          "toggle-mode",
          undefined,
          { userInitiated: true },
          record,
        );
      } else if (command === "restore-original") {
        await activateTab(
          tab.id,
          "original",
          undefined,
          { userInitiated: true },
          record,
        );
      } else if (command === "translate-selection") {
        await activateTab(
          tab.id,
          "translate-selection",
          undefined,
          { userInitiated: true },
          record,
        );
      }
    } catch (e) {
      await showTabActionFeedback(tab.id, classifyActivationError(e, tab.url));
    }
  })();
});

chrome.runtime.onInstalled.addListener(() => {
  void rebuildContextMenus();
});

chrome.runtime.onStartup.addListener(() => {
  void rebuildContextMenus();
  void refreshActiveTabs();
  // Do NOT actively probe mistral on browser startup (ADR 0112 §8.4):
  // probing would wake a sleeping service unnecessarily. Version check & reload
  // run on the first translation or when opening the options page.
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
  void handleContextMenuClick(info, tab, {
    openSettings: (t) => handle({ type: "OPEN_SETTINGS" }, { id: chrome.runtime.id, tab: t }),
    getConfig: config,
    activate: (tabId, command, mode, opts) =>
      activateTab(tabId, command, mode, opts, record),
    showTabActionFeedback,
  });
});
