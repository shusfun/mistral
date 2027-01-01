import type { ChannelKind, ChannelProtocol, RouteState } from "./contract.gen";

export type { ChannelKind, ChannelProtocol, RouteState };

export type TabId =
  | "overview"
  | "translate"
  | "channels"
  | "local-models"
  | "glossary"
  | "connection"
  | "cache"
  | "tasks"
  | "settings";

export interface SidecarStatusResult {
  running: boolean;
  url?: string;
  extension_dir?: string;
  reauth_required?: boolean;
  reauth_reason?: string;
  health?: Record<string, unknown>;
  status?: StatusResponse;
  error_code?: string;
  error_params?: Record<string, unknown>;
  error?: string;
}

export interface FailureRecord {
  code: string;
  category?: string;
  summary?: string;
  detail?: string;
  exit_code?: number;
  log_tail?: string;
  time: string;
}

export interface BackendDecision {
  backend: string;
  quant?: string;
  downgraded?: boolean;
  reason: string;
  gpu_name?: string;
  decided_at: string;
}

export interface RuntimeState {
  state: string;
  stage?: string;
  started_at?: string;
  failure_count?: number;
  last_failure?: FailureRecord;
  backend: string;
  model: string;
  revision: string;
  error?: string;
  warning?: string;
  detail?: string;
  updated_at: string;
  active: number;
  requests: number;
  degraded_cpu?: boolean;
}

export interface Tuning {
  context?: number;
  sequences?: number;
  gpu_layers?: number;
  gpu_memory_utilization?: number;
  kv_cache?: string;
  isq?: string;
  batch_tokens?: number;
}

export interface ManagerSettings {
  theme: "system" | "light" | "dark";
  language: "" | "zh-CN" | "en-US";
  backend: "auto" | "cpu" | "cuda" | "metal";
  model: string;
  model_version?: string;
  previous_model?: string;
  auto_start: boolean;
  idle_minutes: number;
  mirrors?: string[];
  engine: string;
  previous_engine?: string;
  engine_version?: string;
  allowed_extensions?: string[];
  max_running_deployments?: number;
  default_target_lang?: string;
  protected_terms?: string[];
  cache_budget_bytes?: number;
  cache_fallback_any?: boolean;
  cloud_image_confirmed?: boolean;
}

export interface DeploymentView {
  id: string;
  default?: boolean;
  model: string;
  model_name?: string;
  model_version?: string;
  previous_model?: string;
  backend: string;
  auto_start: boolean;
  idle_minutes: number;
  tuning: Tuning;
  fingerprint: string;
  status: RuntimeState;
  port?: number;
}

export interface OperationItem {
  id: string;
  kind: string;
  state: "running" | "pending_restart" | "success" | "failed" | "cancelled" | "interrupted";
  progress: number;
  total: number;
  step: string;
  error?: string;
  detail?: string;
  asset_kind?: string;
  deployment_id?: string;
  trace_id: string;
  started_at?: string;
  updated_at: string;
}

export interface CatalogAsset {
  id: string;
  name?: string;
  kind: string;
  version: string;
  backend?: string;
  format?: string;
  source?: string;
  size: number;
  sha256: string;
  recommended?: boolean;
  repository?: string;
  path?: string;
}

export interface TempStorageReport {
  files?: number;
  bytes?: number;
  partial_bytes?: number;
  partial_count?: number;
  staging_bytes?: number;
  staging_count?: number;
  total_bytes?: number;
}

export interface PackSummary {
  id: string;
  active: number;
  previous?: number;
  root: number;
  staging?: number;
  source_lang: string;
  target_lang: string;
  domain: string;
  enabled: boolean;
  priority: number;
  entries: number;
  raw_bytes: number;
  source_url?: string;
}

export interface TranslationStoreStatus {
  state?: "not_opened";
  revisions?: number;
  packs?: number;
  pack_entries?: number;
  model_entries?: number;
  budget_bytes?: number;
  lookups?: number;
  hits?: number;
  pack_list?: PackSummary[];
}

export interface ClientPairingTicket {
  request_id: string;
  code: string;
  client_type?: string;
  client_id?: string;
  client_label?: string;
  extension_id?: string;
  version?: string;
  status: string;
  reauthorize?: boolean;
  created_at: string;
  expires_at: string;
}

export interface ExtensionStatus {
  directory: string;
  bundle_version: string;
  paired: boolean;
  connected_recent: boolean;
  last_seen_at?: string;
  reported_version?: string;
  grants: Array<{ id: string; display_name?: string; online?: boolean; status?: string }>;
  pending_pairings: ClientPairingTicket[];
}

export interface OCRStatus {
  installed: boolean;
  running: boolean;
  state: string;
  download_bytes: number;
  download_bytes_estimated?: boolean;
  disk_bytes: number;
  engine: string;
  license: string;
}

export interface PrimaryRoute {
  id: string;
  kind: "cloud" | "local" | "none";
  label: string;
  model: string;
}

export interface ChannelParams {
  temperature: number;
  temperature_set?: boolean;
  max_tokens: number;
  disable_thinking: boolean;
}

export interface ChannelModelItem {
  id: string;
  label?: string;
  status: string;
  error?: string;
  latency_ms?: number;
}

export interface ChannelView {
  id: string;
  label: string;
  kind: ChannelKind;
  protocol?: ChannelProtocol;
  base_url: string;
  has_key: boolean;
  model?: string;
  enabled: boolean;
  models?: { fetched_at?: string; items: ChannelModelItem[] };
  params: ChannelParams;
}

export interface RouteHealth {
  state: RouteState;
  until?: string;
  last_error?: string;
  last_error_detail?: string;
  failures?: number;
  last_latency_ms?: number;
  last_success_at?: string;
}

export interface ChannelsResponse {
  channels: ChannelView[];
  route_order: string[];
  cold_start_fastlane: boolean;
  cache_fallback_any?: boolean;
  health: Record<string, RouteHealth>;
}

export interface ChannelTestResult {
  ok: boolean;
  protocol?: string;
  latency_ms: number;
  sample?: string;
  error?: string;
  detail?: string;
}

export interface LiveRecentSegment {
  ts: string;
  client_type: string;
  client_label: string;
  route_id: string;
  model: string;
  source_kind: string;
  duration_ms: number;
  fallback: boolean;
  error: string;
}

export interface LiveSnapshot {
  stats_version: number;
  primary_route: PrimaryRoute;
  route_health: Record<string, RouteHealth>;
  window_1m: { segments: number; requests: number; successes: number; failures: number; cache_hits: number; p50_ms: number };
  recent_segments: LiveRecentSegment[];
  curate_running: boolean;
  inflight_unique: number;
  store_cache: { lookups: number; hits: number };
}

export interface StatusResponse {
  status: RuntimeState;
  settings: ManagerSettings;
  temp_storage: TempStorageReport;
  translation_store?: TranslationStoreStatus;
  extension?: ExtensionStatus;
  channels?: ChannelView[];
  route_order?: string[];
  primary_route?: PrimaryRoute;
  cold_start_fastlane?: boolean;
  route_health?: Record<string, RouteHealth>;
  glossary?: { pending: number };
  ocr: OCRStatus;
  operations: OperationItem[];
  platform: string;
  version: string;
  deployments: DeploymentView[];
  endpoint: string;
  selected_backend: string;
  backend_decision?: BackendDecision;
}

export interface DeviceInfoResponse {
  os: string;
  arch: string;
  cpu: boolean;
  metal: boolean;
  cuda: boolean;
  cuda_reason?: string;
  cpu_cores: number;
  memory: string;
  memory_available?: string;
  gpus: string[];
}

export interface RecommendationResponse {
  backend: "cpu" | "cuda" | "metal";
  tuning: Tuning;
  estimated_bytes: number;
  warnings: string[];
}

export interface OCRLineGeometry {
  box: [number, number, number, number];
  quad?: [
    [number, number],
    [number, number],
    [number, number],
    [number, number],
  ];
  angle?: number;
}

export interface TranslateSegmentResult {
  source: string;
  raw_source?: string;
  box?: [number, number, number, number];
  lines?: OCRLineGeometry[];
  translation?: string;
  channel?: string;
  source_kind?: string;
  error?: string;
}

export interface TranslateResponse {
  segments: TranslateSegmentResult[];
  ocr_text?: string;
  ocr_raw_text?: string;
  ocr_ms?: number;
  image_data_url?: string;
  model_used?: string;
  detected_source_lang?: string;
  fallback_reason?: string;
  cloud_confirmation_required?: boolean;
}

export interface CapabilitiesResponse {
  limits?: {
    max_segments?: number;
    max_segment_chars?: number;
    max_total_chars?: number;
  };
}

export type StatsWindow = "1h" | "24h" | "today" | "48h";

export interface StatsResponse {
  window: StatsWindow;
  total_segments: number;
  clients: Array<{
    client_key: string;
    display_name: string;
    total_segments: number;
    success_rate: number | null;
    cache_hit_rate: number | null;
    p50_ms: number;
    primary_route_label: string;
    primary_model: string;
  }>;
}

export interface GlossaryEntryView {
  id: number;
  en: string;
  target_lang: string;
  translation: string;
  keep_original: boolean;
  source: "manual" | "auto" | "seed";
  status: "active" | "pending" | "rejected";
  confidence: number;
  updated_at: number;
}

export interface GlossaryCurateConfigView {
  enabled: boolean;
  channel_id?: string;
  model?: string;
  frequency: "daily" | "interval" | "manual";
  interval_hours: number;
  schedule_mode: "idle" | "window";
  window_start: string;
  window_end: string;
  daily_call_limit: number;
  auto_adopt_mode: "auto" | "high_confidence" | "all_pending";
  confidence_min?: number;
}

export interface GlossaryBatchView {
  id: string;
  target_lang: string;
  added_count: number;
  updated_count: number;
  pending_count: number;
  status: string;
  channel_label?: string;
  model?: string;
  created_at: number;
}

export interface GlossaryListResponse {
  target_lang: string;
  entries: GlossaryEntryView[];
  protected_terms: string[];
  protected_terms_global?: string[];
  curate_config: GlossaryCurateConfigView;
  curate_models: Array<{ channel_id: string; channel_label: string; model: string; label: string }>;
  batches: GlossaryBatchView[];
}

export interface RevisionItem {
  key: string;
  source: string;
  translation: string;
  source_lang: string;
  target_lang: string;
  domain: string;
  revision: number;
  created_at: number;
}

export interface ClientView {
  id: string;
  client_type: string;
  client_id: string;
  display_name: string;
  label: string;
  client_version: string;
  token_hint: string;
  scopes: string[];
  last_used_at: string | null;
  expires_policy: string;
  expires_at: string | null;
  status: string;
  online: boolean;
}

export interface ClientEventView {
  at: string;
  grant_id: string;
  kind: string;
  detail: string;
}

export interface CacheStatsResponse {
  budget_bytes: number;
  used_bytes: number;
  scopes: Array<{
    scope: string;
    route_id?: string;
    model?: string;
    model_label?: string;
    entries: number;
    bytes: number;
    hits: number;
    misses: number;
  }>;
  since: string;
}
