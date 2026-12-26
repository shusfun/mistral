// 渠道健康表行构建纯逻辑：零 DOM / JSX / Preact 依赖，供单测直接导入。
import { resolveError } from "@shared/design-system/errors";
import {
  deriveChannelStatus,
  deriveLocalStatus,
  isLocalStandby,
  isRouteParticipating,
  pickLastTest,
  type RouteRowLike,
} from "../channels/channel-route";
import { humanizeChannelKind } from "../../format";
import { formatRuntimeState, formatStage, type ManagerLocale } from "../../i18n";
import { LOCAL_ROUTE_ID, type RouteHealth } from "../../llm-types";
import {
  classifyRouteIssue,
  formatRouteRepairTarget,
  formatThrottleText,
  type RouteIssueLevel,
} from "../../overview-view";
import { resolveRouteDegradation } from "../../route-degradation";
import type { RouteId, StatusResponse } from "../../types";
import type { Tone } from "../../ui/primitives";
import type { StatusState } from "../../ui/status-text";
import { formatRetryCountdown } from "./hero-model";

export interface ChannelHealthRowAction {
  kind: "open-logs" | "repair";
  label: string;
  route: RouteId;
  subPath?: string;
}

export interface ChannelHealthRow {
  id: string;
  name: string;
  model: string;
  kindLabel: string;
  state: StatusState;
  statusText: string;
  detail: string;
  tooltip?: string;
  participating: boolean;
  isPrimary: boolean;
  isLocal: boolean;
  undeployed: boolean;
  orderLabel: string;
  latencyMs: number | null;
  issueLevel: RouteIssueLevel;
  actions: ChannelHealthRowAction[];
}

function compactReason(raw: string): string {
  return raw.split(/[，。,；;（(]|\.\s+|\.$/)[0].trim() || raw.trim();
}

function mapToneToStatusState(tone: Tone): StatusState {
  if (tone === "error") return "fault";
  if (tone === "warn") return "attention";
  if (tone === "busy") return "active";
  if (tone === "off") return "off";
  if (tone === "ok") return "ok";
  return "unknown";
}

function formatCooldownStatus(
  rh: RouteHealth | undefined,
  now: number,
  uiLang: "zh-CN" | "en",
): { label: string; detail: string } {
  const en = uiLang === "en";
  const cd = formatRetryCountdown(rh?.until, now, en);
  const label = cd
    ? en
      ? `Cooling down · retry in ${cd}`
      : `冷却中 · ${cd}后重试`
    : en
      ? "Cooling down"
      : "冷却中";
  const parts: string[] = [];
  if (rh?.last_error) {
    const shortErr = compactReason(resolveError(rh.last_error, uiLang).message);
    if (shortErr) {
      const count = typeof rh.failures === "number" && rh.failures > 0 ? rh.failures : 0;
      parts.push(
        count > 0
          ? en
            ? `${shortErr} (${count} in a row)`
            : `${shortErr}（连续 ${count} 次）`
          : shortErr,
      );
    }
  }
  const throttled = formatThrottleText(rh?.limit_cooldown_until, now, en);
  if (throttled) parts.push(throttled);
  return { label, detail: parts.join(" · ") };
}

export function buildChannelHealthRows({
  data,
  routeRows,
  orderLabels,
  health,
  ready,
  now,
  locale,
  uiLang,
}: {
  data: StatusResponse;
  routeRows: readonly RouteRowLike[];
  orderLabels: Record<string, string>;
  health: Record<string, RouteHealth>;
  ready: boolean;
  now: number;
  locale: ManagerLocale;
  uiLang: "zh-CN" | "en";
}): ChannelHealthRow[] {
  const en = uiLang === "en";
  const st = data.status;
  const isTransitioning = st.state === "starting" || st.state === "loading";
  const isRunning = st.state === "running";
  const hasModel = Boolean(data.model_revision);
  const hasEngine = Boolean(data.settings.engine);
  const degradation = resolveRouteDegradation({
    routeOrder: data.route_order ?? routeRows.map((r) => r.id),
    channels: data.channels || [],
    health,
    localLabel: en ? "Local model" : "本地模型",
  });
  const primaryId = degradation.primary?.id ?? "";
  const servingId = degradation.serving?.id ?? "";

  return routeRows.map((row) => {
    const participating = isRouteParticipating(row, ready);
    const rh = health[row.id];
    const isPrimary = Boolean(primaryId) && row.id === primaryId && participating;
    const isServing = Boolean(servingId) && row.id === servingId && participating;
    const throttledText = formatThrottleText(rh?.limit_cooldown_until, now, en);
    const latencyMs =
      typeof rh?.last_latency_ms === "number" &&
      Number.isFinite(rh.last_latency_ms) &&
      rh.last_latency_ms > 0
        ? rh.last_latency_ms
        : null;

    if (row.id === LOCAL_ROUTE_ID) {
      const local = deriveLocalStatus({
        hasModel,
        hasEngine,
        autoStart: Boolean(data.settings.auto_start),
        state: st.state,
        stateLabel: isTransitioning
          ? formatStage(locale, st.stage) || formatRuntimeState(locale, st.state)
          : formatRuntimeState(locale, st.state),
        error: st.error,
        health: rh,
        backend: st.backend || data.selected_backend,
        standby: isLocalStandby({
          rows: routeRows as RouteRowLike[],
          health,
          localDeployed: ready,
          localState: st.state,
        }),
        now,
        en,
      });

      let tone: Tone = local.tone;
      let statusText = local.text;
      let detail = "";
      if (!ready) {
        statusText = en ? "Not deployed" : "未部署";
      } else if (rh?.state === "cooldown") {
        const cdInfo = formatCooldownStatus(rh, now, uiLang);
        tone = "warn";
        statusText = cdInfo.label;
        detail = cdInfo.detail;
      } else if (rh?.state === "half_open") {
        tone = "warn";
        statusText = rh.probing
          ? en
            ? "Trying recovery"
            : "正在试探恢复"
          : en
            ? "Waiting to try recovery"
            : "等待试探恢复";
      } else if (tone === "error") {
        detail = local.sub ? compactReason(local.sub) : en ? "Action required" : "需处理";
      } else if (throttledText) {
        tone = "warn";
        detail = throttledText;
      } else if (isServing && isRunning) {
        statusText = en ? "OK · active" : "正常 · 正在承接";
      } else if (!isRunning && primaryId && primaryId !== LOCAL_ROUTE_ID && participating) {
        detail = en ? "Standby" : "备用";
      }

      const state: StatusState = !ready ? "off" : mapToneToStatusState(tone);
      const repairTarget = formatRouteRepairTarget(row.id, ready);
      const actions: ChannelHealthRowAction[] =
        state === "fault"
          ? [
              {
                kind: "open-logs",
                label: en ? "View logs" : "查看日志",
                route: "tasks",
                subPath: "logs/engine",
              },
              {
                kind: "repair",
                label: en ? "Fix" : "修复",
                route: repairTarget.route,
                subPath: repairTarget.subPath,
              },
            ]
          : [];

      const issueLevel = classifyRouteIssue({ tone, health: rh, participating }, now);
      return {
        id: row.id,
        name: en ? "Local model" : "本地模型",
        model: data.settings.model || "",
        kindLabel: humanizeChannelKind("local", uiLang),
        state,
        statusText,
        detail,
        tooltip: local.detail,
        participating,
        isPrimary,
        isLocal: true,
        undeployed: !ready,
        orderLabel: orderLabels[row.id] ?? "—",
        latencyMs,
        issueLevel,
        actions,
      };
    }

    const ch = row.channel!;
    const derived = deriveChannelStatus({
      channel: ch,
      inRoute: row.inRoute,
      health: rh,
      lastTest: pickLastTest(ch),
      now,
      en,
    });
    let tone: Tone = derived.tone;
    let statusText = derived.text;
    let detail = "";
    if (!participating) {
      // 主状态已写「已停用」时不再重复附注。
      const disabledText = en ? "Disabled" : "已停用";
      detail = statusText === disabledText ? "" : disabledText;
    } else if (rh?.state === "cooldown") {
      const cdInfo = formatCooldownStatus(rh, now, uiLang);
      tone = "warn";
      statusText = cdInfo.label;
      detail = cdInfo.detail;
    } else if (rh?.state === "half_open") {
      tone = "warn";
      statusText = rh.probing
        ? en
          ? "Trying recovery"
          : "正在试探恢复"
        : en
          ? "Waiting to try recovery"
          : "等待试探恢复";
    } else if (tone === "error") {
      if (!ch.has_key) {
        detail = en ? "Key missing" : "缺少 Key";
      } else if (rh?.last_error) {
        detail = compactReason(resolveError(rh.last_error, uiLang).message);
      }
    } else if (throttledText) {
      tone = "warn";
      detail = throttledText;
    } else if (isServing) {
      statusText = en ? "OK · active" : "正常 · 正在承接";
    }

    const state = mapToneToStatusState(tone);
    const repairTarget = formatRouteRepairTarget(row.id, ready);
    const actions: ChannelHealthRowAction[] =
      state === "fault"
        ? [
            {
              kind: "repair",
              label: en ? "Fix" : "修复",
              route: repairTarget.route,
              subPath: repairTarget.subPath,
            },
          ]
        : [];

    const issueLevel = classifyRouteIssue({ tone, health: rh, participating }, now);
    return {
      id: row.id,
      name: ch.label,
      model: ch.kind === "deepl" ? "DeepL" : ch.model || "",
      kindLabel: humanizeChannelKind(ch.kind, uiLang),
      state,
      statusText,
      detail,
      tooltip: derived.detail,
      participating,
      isPrimary,
      isLocal: false,
      undeployed: false,
      orderLabel: orderLabels[row.id] ?? "—",
      latencyMs,
      issueLevel,
      actions,
    };
  });
}
