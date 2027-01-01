import type { CapabilityClient, CapabilitySidecarEvent, InvokeOptions } from "@berth/ui-sdk";
import type { RuntimeAction, SidecarMethod } from "./contract.gen";
import { isTranslateStreamEvent, type TranslateStreamEvent } from "./translate/stream";
import type {
  CacheStatsResponse,
  CapabilitiesResponse,
  CatalogAsset,
  ChannelTestResult,
  ChannelsResponse,
  ClientEventView,
  ClientView,
  DeploymentView,
  DeviceInfoResponse,
  GlossaryListResponse,
  LiveSnapshot,
  ManagerSettings,
  OperationItem,
  PackSummary,
  RecommendationResponse,
  RevisionItem,
  SidecarStatusResult,
  StatsResponse,
  StatsWindow,
  TempStorageReport,
  TranslateResponse,
} from "./types";

function stripUndefinedDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((item) => item !== undefined).map((item) => stripUndefinedDeep(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out;
  }
  return value;
}

function cleanParams(params?: Record<string, unknown>): Record<string, unknown> {
  if (!params) return {};
  const cleaned = stripUndefinedDeep(params);
  if (cleaned !== null && typeof cleaned === "object" && !Array.isArray(cleaned)) {
    return cleaned as Record<string, unknown>;
  }
  return {};
}

export class MistralApiClient {
  private readonly client: CapabilityClient;

  constructor(client: CapabilityClient) {
    this.client = client;
  }

  private invoke<T>(method: SidecarMethod, params?: Record<string, unknown>, options?: InvokeOptions): Promise<T> {
    return this.client.invoke<T>(method, cleanParams(params), options);
  }

  status(options?: InvokeOptions): Promise<SidecarStatusResult> {
    return this.invoke<SidecarStatusResult>("mistral.status", {}, options);
  }

  live(options?: InvokeOptions): Promise<LiveSnapshot> {
    return this.invoke<LiveSnapshot>("mistral.live", {}, options);
  }

  stats(window: StatsWindow): Promise<StatsResponse> {
    return this.invoke<StatsResponse>("mistral.stats", { window });
  }

  capabilities(backend?: string): Promise<CapabilitiesResponse> {
    return this.invoke<CapabilitiesResponse>("mistral.capabilities", { backend });
  }

  devices(): Promise<DeviceInfoResponse> {
    return this.invoke<DeviceInfoResponse>("mistral.devices");
  }

  recommend(model?: string, version?: string): Promise<RecommendationResponse> {
    return this.invoke<RecommendationResponse>("mistral.recommend.get", { model, version });
  }

  translate(
    params: {
      text?: string;
      image_base64?: string;
      image_path?: string;
      include_image_preview?: boolean;
      source_lang?: string;
      target_lang: string;
      routing?: string;
      model?: string;
      preserve_lines?: boolean;
      confirm_cloud_image?: boolean;
      ready_only?: boolean;
      ocr_derived?: boolean;
    },
    options?: InvokeOptions,
  ): Promise<TranslateResponse> {
    return this.invoke<TranslateResponse>("mistral.translate", params, options);
  }

  translateStream(
    params: {
      source_lang?: string;
      target_lang: string;
      domain?: string;
      routing?: string;
      model?: string;
      segments: Array<{ index: number; source: string; priority?: number }>;
    },
    options?: {
      requestId?: string;
      signal?: AbortSignal;
      onEvent?: (event: TranslateStreamEvent) => void;
    },
  ): Promise<unknown> {
    const onSidecarEvent = options?.onEvent
      ? (ev: CapabilitySidecarEvent) => {
          if (ev.topic === "translate.stream" && isTranslateStreamEvent(ev.data)) {
            options.onEvent?.(ev.data);
          }
        }
      : undefined;
    return this.invoke("mistral.translate.stream", params, {
      requestId: options?.requestId,
      signal: options?.signal,
      onEvent: onSidecarEvent,
    });
  }

  cancelRequest(requestId: string): Promise<void> {
    if (!this.client.cancel) return Promise.resolve();
    return this.client.cancel(requestId);
  }

  runtimeControl(action: RuntimeAction, id?: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.runtime.control", { action, id });
  }

  cancelTask(id: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.tasks.cancel", { id });
  }

  channelsList(): Promise<ChannelsResponse> {
    return this.invoke<ChannelsResponse>("mistral.channels.list");
  }

  channelsSave(channel: Record<string, unknown>): Promise<{ ok: boolean }> {
    return this.invoke("mistral.channels.save", { channel });
  }

  channelsDelete(id: string): Promise<{ ok: boolean }> {
    return this.invoke("mistral.channels.delete", { id });
  }

  channelsOrder(routeOrder: string[], coldStartFastlane?: boolean): Promise<{ ok: boolean }> {
    return this.invoke("mistral.channels.order", {
      route_order: routeOrder,
      cold_start_fastlane: coldStartFastlane,
    });
  }

  channelsProbeModels(params: Record<string, unknown>): Promise<{ ok: boolean; models?: { items: Array<{ id: string }> } }> {
    return this.invoke("mistral.channels.models", params);
  }

  channelsTest(params: Record<string, unknown>): Promise<ChannelTestResult> {
    return this.invoke<ChannelTestResult>("mistral.channels.test", params);
  }

  modelsList(): Promise<{ models: CatalogAsset[]; deployments: DeploymentView[] }> {
    return this.invoke("mistral.models.list");
  }

  catalogGet(): Promise<{ assets?: CatalogAsset[]; models?: CatalogAsset[] }> {
    return this.invoke("mistral.catalog.get");
  }

  assetsList(params?: { backend?: string; repository?: string; refresh?: boolean }): Promise<{ assets?: CatalogAsset[] }> {
    return this.invoke("mistral.assets.list", params);
  }

  assetInstall(params: Record<string, unknown>): Promise<{ ok?: boolean; id?: string }> {
    return this.invoke("mistral.assets.install", params);
  }

  deploymentSave(params: Record<string, unknown>): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.deployments.save", params);
  }

  deploymentPrepare(params: Record<string, unknown>): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.deployments.prepare", params);
  }

  deploymentDelete(id: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.deployments.delete", { id });
  }

  deploymentRollback(id: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.deployments.rollback", { id });
  }

  deploymentLogs(id: string): Promise<{ logs: string }> {
    return this.invoke("mistral.deployments.logs", { id });
  }

  deploymentUiTicket(id?: string): Promise<{ path: string; expires_at: string; deployment_id: string }> {
    return this.invoke("mistral.deployments.ui_ticket", id ? { id } : {});
  }

  modelImport(source: string): Promise<OperationItem> {
    return this.invoke<OperationItem>("mistral.models.import", { source });
  }

  modelDelete(params: { id?: string; name?: string; version?: string; path?: string }): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.models.delete", params);
  }

  modelRollback(): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.models.rollback", {});
  }

  glossaryList(targetLang: string): Promise<GlossaryListResponse> {
    return this.invoke<GlossaryListResponse>("mistral.glossary.list", { target_lang: targetLang });
  }

  glossarySave(params: { id?: number; en: string; target_lang: string; translation: string; keep_original: boolean }): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.glossary.save", params);
  }

  glossaryDelete(id: number): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.glossary.delete", { id });
  }

  glossaryAdopt(id: number): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.glossary.adopt", { id });
  }

  glossaryReject(id: number): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.glossary.reject", { id });
  }

  glossaryBatch(action: "adopt" | "reject" | "delete", ids: number[]): Promise<{ done: number; failed: Array<{ id: number; code: string }> }> {
    return this.invoke("mistral.glossary.batch", { action, ids });
  }

  glossaryImport(targetLang: string, entries: Array<{ en: string; translation: string; keep_original?: boolean }>): Promise<{ imported?: number; count?: number }> {
    return this.invoke("mistral.glossary.import", { target_lang: targetLang, entries });
  }

  glossaryCurateConfig(config: Record<string, unknown>): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.glossary.curate.config", config);
  }

  glossaryCurateRun(targetLang?: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.glossary.curate.run", { target_lang: targetLang });
  }

  glossaryUndoBatch(id: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.glossary.batches.undo", { id });
  }

  packsList(): Promise<{ packs?: PackSummary[] }> {
    return this.invoke("mistral.packs.list");
  }

  packImport(params: { path: string; source?: string }): Promise<{ manifest?: PackSummary; status?: unknown }> {
    return this.invoke("mistral.packs.import", params);
  }

  packConfigure(params: { id: string; enabled?: boolean; priority?: number }): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.packs.configure", params);
  }

  packRollback(id: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.packs.rollback", { id });
  }

  packAbort(id: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.packs.abort", { id });
  }

  packDelete(id: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.packs.delete", { id });
  }

  revisionsList(limit = 100): Promise<{ items?: RevisionItem[]; revisions?: RevisionItem[] }> {
    return this.invoke("mistral.revisions.list", { limit });
  }

  revisionSave(params: { source: string; translation: string; source_lang: string; target_lang: string; domain?: string }): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.revisions.save", params);
  }

  revisionDelete(params: { key?: string; clear?: boolean }): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.revisions.delete", params);
  }

  clientsList(status: "active" | "ended" | "all"): Promise<{ clients: ClientView[] }> {
    return this.invoke("mistral.clients.list", { status });
  }

  clientsEvents(limit = 100): Promise<{ events: ClientEventView[] }> {
    return this.invoke("mistral.clients.events", { limit });
  }

  clientsPolicyGet(): Promise<{ idle_days: number }> {
    return this.invoke("mistral.clients.policy.get");
  }

  clientsPolicySet(idleDays: number): Promise<{ idle_days: number }> {
    return this.invoke("mistral.clients.policy.set", { idle_days: idleDays });
  }

  clientUpdate(id: string, params: { display_name?: string; expires_policy?: string }): Promise<ClientView> {
    return this.invoke("mistral.clients.update", { id, ...params });
  }

  clientDelete(id: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.clients.delete", { id });
  }

  clientsPrune(): Promise<{ pruned: number }> {
    return this.invoke("mistral.clients.prune", {});
  }

  pairApprove(requestId: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.clients.pair.approve", { request_id: requestId });
  }

  pairReject(requestId: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.clients.pair.reject", { request_id: requestId });
  }

  tokenGet(): Promise<{ token: string }> {
    return this.invoke("mistral.token.get");
  }

  tokenRotate(): Promise<{ token: string }> {
    return this.invoke("mistral.token.rotate", {});
  }

  cacheStats(): Promise<CacheStatsResponse> {
    return this.invoke<CacheStatsResponse>("mistral.cache.stats");
  }

  cacheClear(params: Record<string, unknown>): Promise<{ ok?: boolean; cleared?: number }> {
    return this.invoke("mistral.cache.clear", params);
  }

  logsGet(): Promise<{ logs: string }> {
    return this.invoke("mistral.logs.get");
  }

  diagnosticsGet(): Promise<unknown> {
    return this.invoke("mistral.diagnostics.get");
  }

  storageTemp(): Promise<TempStorageReport> {
    return this.invoke<TempStorageReport>("mistral.storage.temp");
  }

  storageCleanup(): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.storage.cleanup", {});
  }

  usageClear(): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.usage.clear", {});
  }

  ocrInstall(source?: string): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.ocr.install", { source });
  }

  ocrDelete(): Promise<{ ok?: boolean }> {
    return this.invoke("mistral.ocr.delete", {});
  }

  settingsSave(patch: Partial<ManagerSettings> & Record<string, unknown>): Promise<{ ok?: boolean; settings?: ManagerSettings }> {
    return this.invoke("mistral.settings.save", patch);
  }

  settingsReset(): Promise<{ ok?: boolean; settings?: ManagerSettings }> {
    return this.invoke("mistral.settings.reset", {});
  }
}
