// 渠道草稿纯逻辑与模块级草稿 store：脏检查、覆盖字段、测试快照、模型不在列表判定、切页保活草稿。
import type {
  ChannelDraft,
  ChannelModels,
  ChannelProbeOverrides,
  ChannelView,
} from "../../llm-types";
import type { SessionTestOutcome } from "./channel-errors";
import { mergeAdaptations } from "./channel-errors";

export interface TestSnapshot {
  kind: string;
  protocol: string;
  baseUrl: string;
  key: string;
  model: string;
  temperatureSet?: boolean;
  temperature?: number;
}

export type EditorFieldErrors = { base_url?: string; model?: string; key?: string; form?: string };

export interface ChannelEditorDraftState {
  sessionKey: string | null;
  draft: ChannelDraft;
  current?: ChannelView;
  keyInput: string;
  replacingKey: boolean;
  clearKey: boolean;
  errors: EditorFieldErrors;
  draftModels?: ChannelModels;
  overrideModels?: ChannelModels;
  draftDetected: Record<string, string>;
  test?: SessionTestOutcome;
  testSnap?: TestSnapshot;
}

export function draftFrom(ch?: ChannelView): ChannelDraft {
  return {
    id: ch?.id,
    label: ch?.label || "",
    kind: ch?.kind || "llm",
    protocol: ch?.protocol || "auto",
    base_url: ch?.base_url || "",
    model: ch?.model || "",
    enabled: ch?.enabled ?? true,
    params: ch?.params
      ? {
          temperature: ch.params.temperature ?? 0,
          temperature_set: Boolean(ch.params.temperature_set),
          max_tokens: ch.params.max_tokens ?? 0,
          disable_thinking: ch.params.disable_thinking ?? true,
        }
      : { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true },
  };
}

/** 逐字段判断渠道表单是否有未保存修改（忽略仅空白变化，不用 JSON.stringify）。 */
export function isChannelDraftDirty(
  base: ChannelDraft,
  draft: ChannelDraft,
  keyInput: string,
  clearKey: boolean,
): boolean {
  if (keyInput.trim() !== "" || clearKey) return true;
  if ((base.label || "").trim() !== (draft.label || "").trim()) return true;
  if (base.kind !== draft.kind) return true;
  if (base.protocol !== draft.protocol) return true;
  if ((base.base_url || "").trim() !== (draft.base_url || "").trim()) return true;
  if ((base.model || "").trim() !== (draft.model || "").trim()) return true;
  if (base.enabled !== draft.enabled) return true;
  const bp = base.params || { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true };
  const dp = draft.params || { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true };
  const baseTempSet = Boolean(bp.temperature_set);
  const draftTempSet = Boolean(dp.temperature_set);
  if (baseTempSet !== draftTempSet) return true;
  if (draftTempSet && bp.temperature !== dp.temperature) return true;
  if (bp.max_tokens !== dp.max_tokens) return true;
  if (bp.disable_thinking !== dp.disable_thinking) return true;
  return false;
}

/** 编辑已有渠道时，提取探测覆盖字段。有任一连接字段改动时返回覆盖对象，否则返回 undefined。 */
export function getConnectionOverrides(
  base: ChannelView | undefined,
  draft: ChannelDraft,
  keyInput: string,
): ChannelProbeOverrides | undefined {
  if (!base?.id) return undefined;
  const baseUrl = draft.base_url.trim();
  const key = keyInput.trim();
  const baseProto = base.protocol || "auto";
  const changed =
    draft.kind !== base.kind ||
    (draft.kind === "llm" && draft.protocol !== baseProto) ||
    baseUrl !== (base.base_url || "").trim() ||
    key !== "";
  if (!changed) return undefined;
  const overrides: ChannelProbeOverrides = {
    kind: draft.kind,
    base_url: baseUrl,
    ...(draft.kind === "llm" ? { protocol: draft.protocol } : {}),
  };
  if (key) overrides.api_key = key;
  return overrides;
}

/** 生成测试快照：底栏结论只在当前配置与测试时完全一致时显示。 */
export function buildTestSnapshot(
  draft: ChannelDraft,
  keyInput: string,
  model?: string,
): TestSnapshot {
  const tempSet = Boolean(draft.params?.temperature_set);
  return {
    kind: draft.kind,
    protocol: draft.kind === "llm" ? draft.protocol : "",
    baseUrl: draft.base_url.trim(),
    key: keyInput.trim(),
    model: draft.kind === "llm" ? (model ?? draft.model).trim() : "",
    temperatureSet: tempSet,
    temperature: tempSet ? clampTemperature(draft.params?.temperature ?? 0) : 0,
  };
}

export function isTestSnapshotEqual(a: TestSnapshot | undefined, b: TestSnapshot): boolean {
  if (!a) return false;
  return (
    a.kind === b.kind &&
    a.protocol === b.protocol &&
    a.baseUrl === b.baseUrl &&
    a.key === b.key &&
    a.model === b.model &&
    Boolean(a.temperatureSet) === Boolean(b.temperatureSet) &&
    (!a.temperatureSet || a.temperature === b.temperature)
  );
}

/** 当前填写的模型是否不在拉取到的列表中。 */
export function isModelMissingFromList(
  model: string | undefined,
  items: readonly { id: string }[] | undefined,
): boolean {
  const trimmed = (model || "").trim();
  if (!trimmed || !items || items.length === 0) return false;
  return !items.some((m) => m.id === trimmed);
}

/** 最大输出 Token 限制在 0 到 65536 之间。 */
export function clampMaxTokens(raw: string | number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(65536, Math.round(n)));
}

/** 温度限制在 0 到 2 之间，保留两位小数。 */
export function clampTemperature(raw: string | number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.max(0, Math.min(2, n)) * 100) / 100;
}

/** 创建空抽屉草稿状态。 */
export function createEmptyEditorState(
  channel?: ChannelView,
  lastTest?: SessionTestOutcome,
): ChannelEditorDraftState {
  const nextDraft = draftFrom(channel);
  return {
    sessionKey: channel?.id ? `edit:${channel.id}` : "new",
    draft: nextDraft,
    current: channel,
    keyInput: "",
    replacingKey: false,
    clearKey: false,
    errors: {},
    draftModels: undefined,
    overrideModels: undefined,
    draftDetected: {},
    test: lastTest,
    testSnap:
      lastTest && channel ? buildTestSnapshot(nextDraft, "", lastTest.model ?? nextDraft.model) : undefined,
  };
}

/**
 * 模块级抽屉草稿存储：切页保活或页面重建时不丢失未保存输入。
 * 仅在显式关闭抽屉、保存成功或切换编辑对象时重置。
 */
export function createChannelEditorDraftStore() {
  let state: ChannelEditorDraftState | null = null;
  let editingTarget: { open: boolean; channel?: ChannelView } = { open: false };

  return {
    getEditing(): { open: boolean; channel?: ChannelView } {
      return editingTarget;
    },
    setEditing(next: { open: boolean; channel?: ChannelView }) {
      editingTarget = next;
    },
    getState(): ChannelEditorDraftState | null {
      return state;
    },
    ensure(sessionKey: string, channel?: ChannelView, lastTest?: SessionTestOutcome): ChannelEditorDraftState {
      if (state && state.sessionKey === sessionKey) {
        return state;
      }
      state = createEmptyEditorState(channel, lastTest);
      return state;
    },
    setState(next: ChannelEditorDraftState) {
      state = next;
    },
    clear() {
      state = null;
      editingTarget = { open: false };
    },
  };
}

/** 提取地址主机名，解析失败回退原文。 */
export function hostLabelOf(url: string): string {
  try {
    return new URL(url.trim()).host;
  } catch {
    return url.trim();
  }
}

/** 将探测/测试错误码映射到表单字段。 */
export function fetchErrorField(code: string): keyof EditorFieldErrors {
  if (
    code === "cloud_key_required" ||
    code === "deepl_key_required" ||
    code === "cloud_auth_rejected" ||
    code === "deepl_auth_rejected" ||
    code === "invalid_api_key"
  ) {
    return "key";
  }
  if (code === "invalid_endpoint" || code === "cloud_connection_failed" || code === "http_404") return "base_url";
  return "model";
}

/** 测试结果写回本地模型列表，保留已测状态与自动适配策略。 */
export function markModelResult(
  models: ChannelModels | undefined,
  id: string,
  ok: boolean,
  error: string | undefined,
  latency: number,
  adaptations?: string[],
): ChannelModels {
  const items = [...(models?.items || [])];
  const at = new Date().toISOString();
  const i = items.findIndex((m) => m.id === id);
  const existingAdapt = i >= 0 ? items[i].adaptations : undefined;
  const mergedAdapt = ok ? mergeAdaptations(existingAdapt, adaptations) : existingAdapt;
  const next = {
    id,
    status: ok ? ("ok" as const) : ("failed" as const),
    error: ok ? undefined : error,
    tested_at: at,
    latency_ms: ok ? latency : undefined,
    ...(mergedAdapt?.length ? { adaptations: mergedAdapt } : {}),
  };
  if (i >= 0) items[i] = { ...items[i], ...next };
  else items.push(next);
  return { fetched_at: models?.fetched_at, items };
}

export const channelEditorDraftStore = createChannelEditorDraftStore();
