import type { OverlayLineGeom } from "./image-overlay-color";
import type {
  ChannelView,
  ClientGrantItem,
  ClientPairingTicket,
  RouteHealth,
} from "./llm-types";

export type RouteId =
  | "overview"
  | "translate"
  | "channels"
  | "local-models"
  | "glossary"
  | "connection"
  | "cache"
  | "tasks"
  | "settings";

export interface GlossaryBatchFailure {
  id: number;
  code: string;
}

export interface GlossaryBatchResult {
  done: number;
  failed: GlossaryBatchFailure[];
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
  gpu_available_bytes?: number;
  required_bytes?: number;
  decided_at: string;
}

export interface RuntimeState {
  state: string;
  stage?: string;
  started_at?: string;
  estimated_ms?: number;
  cooldown_until?: string;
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
  previous_model_version?: string;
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
  screenshot_hotkey?: string;
  launch_at_login?: boolean;
  cloud_image_confirmed?: boolean;
}

export interface DeploymentView {
  id: string;
  default?: boolean;
  model: string;
  model_version?: string;
  previous_model?: string;
  previous_model_version?: string;
  backend: string;
  auto_start: boolean;
  idle_minutes: number;
  tuning: Tuning;
  fingerprint: string;
  status: RuntimeState;
  /** 实例监听端口；仅运行中有值（引擎端口动态分配），缺失界面显示「—」。 */
  port?: number;
}

export interface PrepareRequest {
  id?: string;
  model: string;
  model_version?: string;
  repository?: string;
  backend?: string;
  recommend?: boolean;
  start?: boolean;
  restart?: boolean;
  auto_start?: boolean;
  idle_minutes?: number;
  tuning?: Tuning;
}

export interface OperationItem {
  id: string;
  kind: string;
  state:
    | "running"
    | "pending_restart"
    | "success"
    | "failed"
    | "cancelled"
    | "interrupted";
  progress: number;
  total: number;
  step: string;
  error?: string;
  detail?: string;
  asset_kind?: string;
  asset_id?: string;
  backend?: string;
  repository?: string;
  source?: string;
  deployment_id?: string;
  prepare?: PrepareRequest;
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
  url?: string;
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

export interface UsageSummaryView {
  today_cloud_requests: number;
  today_cloud_tokens: number;
  total_cloud_requests: number;
  total_cloud_retries: number;
  total_local_requests: number;
  total_prompt_tokens: number;
  total_completion_tokens: number;
  estimated_count: number;
}

export interface TranslationStoreStatus {
  /** 插件模式下翻译库尚未打开时后端只返回 {state:"not_opened"}，其余字段缺失。 */
  state?: "not_opened";
  revisions: number;
  packs: number;
  pack_entries: number;
  model_entries: number;
  local_cache_entries: number;
  cloud_cache_entries: number;
  model_cache_bytes: number;
  total_block_bytes: number;
  pending_entries: number;
  pending_bytes: number;
  budget_bytes: number;
  write_error?: string;
  lookups: number;
  hits: number;
  pack_list?: PackSummary[];
  usage: UsageSummaryView;
}

export interface ExtensionStatus {
  directory: string;
  bundle_version: string;
  paired: boolean;
  connected_recent: boolean;
  last_seen_at?: string;
  reported_version?: string;
  grants: ClientGrantItem[];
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
  platform_capture: boolean;
}

export interface PrimaryRoute {
  id: string;
  kind: "cloud" | "local" | "none";
  label: string;
  model: string;
  min_cache_tier: "cloud" | "";
}

export interface LiveWindow1m {
  segments: number;
  chars: number;
  requests: number;
  successes: number;
  failures: number;
  cache_hits: number;
  fallbacks: number;
  p50_ms: number;
}

export interface LiveRecentSegment {
  ts: string;
  client_type: "t3pt" | "extension" | "manager" | "api" | "curate" | (string & {});
  client_label: string;
  route_id: string;
  model: string;
  source_kind:
    | "cloud"
    | "local"
    | "cache"
    | "cache-template"
    | "term"
    | "verbatim"
    | "deepl"
    | (string & {});
  duration_ms: number;
  fallback: boolean;
  fallback_from_route?: string;
  fallback_from_error?: string;
  error: string;
}

export interface LiveStoreCache {
  lookups: number;
  hits: number;
}

/** 契约 B 补充：翻译段计数窗口（近 1 小时滚动 / 自启动）。 */
export interface LiveTranslationWindow {
  segments: number;
  successes: number;
  failures: number;
  cache_hits: number;
}

export interface LiveSinceStart extends LiveTranslationWindow {
  started_at: string;
}

export interface LiveSnapshot {
  stats_version: number;
  primary_route: PrimaryRoute;
  route_health: Record<string, RouteHealth>;
  window_1m: LiveWindow1m;
  /** 旧后端（< WB）没有，前端按「暂无」处理。 */
  since_start?: LiveSinceStart;
  window_1h?: LiveTranslationWindow;
  recent_segments: LiveRecentSegment[];
  curate_running: boolean;
  inflight_unique: number;
  inflight_coalesced?: number;
  store_cache: LiveStoreCache;
}

export interface StatusResponse {
  status: RuntimeState;
  settings: ManagerSettings;
  recovered_from_backup: boolean;
  evicted_deployments?: string[];
  temp_storage: TempStorageReport;
  translation_store?: TranslationStoreStatus;
  extension?: ExtensionStatus;
  extension_version?: string;
  channels?: ChannelView[];
  route_order?: string[];
  primary_route?: PrimaryRoute;
  cold_start_fastlane?: boolean;
  cache_fallback_any?: boolean;
  route_health?: Record<string, RouteHealth>;
  glossary?: { pending: number };
  ocr: OCRStatus;
  operations: OperationItem[];
  platform: string;
  version: string;
  instance?: string;
  update_release_url?: string;
  model_revision: string;
  deployment_revision: string;
  deployments: DeploymentView[];
  endpoint: string;
  selected_backend: string;
  backend_decision?: BackendDecision;
  update_result?: Record<string, unknown>;
  plugin_mode?: boolean;
  manager_token_hint?: string;
}

export interface GPUDetail {
  name: string;
  driver: string;
  total_bytes: number;
  available_bytes: number;
}

export interface DeviceInfoResponse {
  os: string;
  arch: string;
  cpu: boolean;
  metal: boolean;
  cuda: boolean;
  cuda_reason?: string;
  vc_runtime?: boolean;
  cpu_cores: number;
  memory: string;
  memory_available?: string;
  memory_bytes?: number;
  available_bytes?: number;
  gpus: string[];
  gpu_details?: GPUDetail[];
}

export interface RecommendationResponse {
  device: {
    os: string;
    arch: string;
    cpu_cores: number;
    memory_total_bytes: number;
    memory_available_bytes: number;
    unified_memory: boolean;
    metal: boolean;
    cuda: boolean;
    gpus: GPUDetail[];
  };
  backend: "cpu" | "cuda" | "metal";
  tuning: Tuning;
  estimated_bytes: number;
  estimated_loading_bytes: number;
  warnings: string[];
  advisory: boolean;
}

export interface CapabilitiesResponse {
  engine: string;
  features: Partial<Record<keyof Tuning, boolean>>;
}

export interface TranslateSegment {
  source: string;
  raw_source?: string;
  box?: [number, number, number, number];
  lines?: OverlayLineGeom[];
  translation?: string;
  channel?: string;
  source_kind?: string;
  error?: string;
}

export interface DesktopTranslateResponse {
  segments: TranslateSegment[];
  cloud_confirmation_required?: boolean;
  ocr_text?: string;
  ocr_raw_text?: string;
  ocr_ms?: number;
  fallback_reason?: string;
  model_used?: string;
  detected_source_lang?: string;
}

export type StatsWindow = "1h" | "24h" | "today" | "48h";

export interface RouteStatsView {
  route_id: string;
  route_label: string;
  model: string;
  total_segments: number;
  success_count: number;
  failure_count: number;
  request_count?: number;
  cache_hits: number;
  term_kept: number;
  term_missed?: number;
  verbatim_count: number;
  fallback_count: number;
  chars: number;
  success_rate: number | null;
  p50_ms: number;
  p95_ms: number;
  errors: Record<string, number>;
}

export interface ClientStatsView {
  client_key: string;
  client_type: string;
  client_id: string;
  display_name: string;
  total_segments: number;
  success_count: number;
  failure_count: number;
  request_count?: number;
  cache_hits: number;
  term_kept: number;
  term_missed?: number;
  verbatim_count: number;
  fallback_count: number;
  chars: number;
  success_rate: number | null;
  cache_hit_rate: number | null;
  p50_ms: number;
  p95_ms: number;
  primary_route_id: string;
  primary_route_label: string;
  primary_model: string;
  errors: Record<string, number>;
  routes: RouteStatsView[];
}

export interface StatsResponse {
  window: StatsWindow;
  window_start: string;
  window_end: string;
  timezone: string;
  total_segments: number;
  total_requests?: number;
  clients: ClientStatsView[];
}
