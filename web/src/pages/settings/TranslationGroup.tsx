import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  Select,
  SettingGroup,
  SettingRow,
  Switch,
  confirmAction,
  resolveError,
} from "@shared/design-system";
import sharedRules from "@shared/translation-rules.json";
import { api } from "../../api";
import {
  coldStartBlockReason,
  computeRouteMetrics,
  type RouteRowLike,
} from "../channels/channel-route";
import { formatCount } from "../../format";
import { toUiLang, type ManagerLocale } from "../../i18n";
import { llmApi } from "../../llm-api";
import { LOCAL_ROUTE_ID, type ChannelsResponse } from "../../llm-types";
import type { StatusResponse } from "../../types";
import { FaultBanner } from "../../ui/fault-banner";
import { Menu } from "../../ui/overlays";
import { SavedHint } from "../../ui/saved-hint";
import { Tag } from "../../ui/primitives";
import {
  buildTargetLangOptions,
  deriveColdStartView,
  shouldCommitSetting,
  type SettingsItemId,
} from "./model";
import { useFieldSave } from "./useSettingSave";

export function TranslationGroup({
  data,
  locale,
  visibleItems,
  onRefresh,
  resetEpoch,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  visibleItems: ReadonlySet<SettingsItemId>;
  onRefresh: (trace?: string) => Promise<void>;
  resetEpoch: number;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const cfg = data.settings;

  const savedDefaultLang = cfg.default_target_lang || "zh-CN";
  const [defaultTargetLang, setDefaultTargetLang] = useState(savedDefaultLang);

  const [channelsState, setChannelsState] = useState<ChannelsResponse | null>(null);
  const [channelsError, setChannelsError] = useState<string | null>(null);
  const [fastlane, setFastlane] = useState(Boolean(data.cold_start_fastlane));
  const [resettingUsage, setResettingUsage] = useState(false);

  const langSave = useFieldSave(uiLang);
  const fastlaneSave = useFieldSave(uiLang);
  const usageSave = useFieldSave(uiLang);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDefaultTargetLang(savedDefaultLang);
  }, [savedDefaultLang, resetEpoch]);

  useEffect(() => {
    if (typeof data.cold_start_fastlane === "boolean") {
      setFastlane(data.cold_start_fastlane);
    }
  }, [data.cold_start_fastlane, resetEpoch]);

  const loadChannels = useCallback(async () => {
    setChannelsError(null);
    try {
      const resp = await llmApi.listChannels({ silent: true });
      if (!mountedRef.current) return;
      setChannelsState(resp);
      setFastlane(Boolean(resp.cold_start_fastlane));
    } catch (err) {
      if (!mountedRef.current) return;
      setChannelsError(resolveError(err, uiLang).message);
    }
  }, [uiLang]);

  const routeSig = `${(data.route_order || []).join(",")}|${(data.channels || []).map((c) => `${c.id}:${c.enabled ? 1 : 0}:${c.has_key ? 1 : 0}`).join(",")}|${data.cold_start_fastlane ? 1 : 0}`;
  useEffect(() => {
    void loadChannels();
  }, [routeSig, resetEpoch, loadChannels]);

  const localDeployed = Boolean(data.settings.model && data.settings.engine);
  const routeRows = useMemo<RouteRowLike[]>(() => {
    const channels = channelsState?.channels ?? data.channels ?? [];
    const order = channelsState?.route_order ?? data.route_order ?? [];
    const byId = new Map(channels.map((c) => [c.id, c]));
    const out: RouteRowLike[] = order
      .filter((id) => id === LOCAL_ROUTE_ID || byId.has(id))
      .map((id) => ({ id, inRoute: true, channel: byId.get(id) }));
    const seen = new Set(out.map((r) => r.id));
    for (const c of channels) {
      if (!seen.has(c.id)) out.push({ id: c.id, inRoute: false, channel: c });
    }
    if (!seen.has(LOCAL_ROUTE_ID)) out.push({ id: LOCAL_ROUTE_ID, inRoute: false });
    return out;
  }, [channelsState, data.channels, data.route_order]);

  const metrics = useMemo(
    () => computeRouteMetrics(routeRows, { localDeployed, primaryRoute: data.primary_route }),
    [routeRows, localDeployed, data.primary_route],
  );

  const handleTargetLang = (next: string) => {
    const prev = defaultTargetLang;
    if (!shouldCommitSetting(next, prev)) return;
    setDefaultTargetLang(next);
    void langSave.run(
      async () => {
        await api("/api/v1/settings", { default_target_lang: next });
        await onRefresh();
      },
      () => setDefaultTargetLang(prev),
    );
  };

  const handleFastlane = (next: boolean) => {
    if (!metrics.fastlaneEffective) return;
    const prev = fastlane;
    if (!shouldCommitSetting(next, prev)) return;
    setFastlane(next);
    void fastlaneSave.run(
      async () => {
        const latest = channelsState ?? (await llmApi.listChannels());
        const routeOrder = latest.route_order;
        await llmApi.setOrder(routeOrder, next);
        if (mountedRef.current) {
          setChannelsState({
            ...latest,
            route_order: routeOrder,
            cold_start_fastlane: next,
          });
        }
        await onRefresh();
      },
      () => setFastlane(prev),
    );
  };

  const handleResetUsage = async () => {
    const ok = await confirmAction({
      title: en ? "Reset usage counters?" : "清零用量统计？",
      message: en
        ? "Today's and cumulative cloud usage counters will be reset to 0."
        : "今日和累计的云端请求计数都会重置为 0。",
      danger: true,
      confirmLabel: en ? "Reset" : "清零",
      lang: uiLang,
    });
    if (!ok) return;
    setResettingUsage(true);
    try {
      await usageSave.run(async () => {
        await api("/api/v1/usage/clear", {});
        await onRefresh();
      });
    } finally {
      setResettingUsage(false);
    }
  };

  const targetLangOptions = buildTargetLangOptions(sharedRules.targetLanguages, en);

  const usage = data.translation_store?.usage;
  const usageDesc = usage
    ? en
      ? `Today ${formatCount(usage.today_cloud_requests, uiLang)} (${formatCount(usage.today_cloud_tokens, uiLang)} tokens) · ${formatCount(usage.total_cloud_requests, uiLang)} total`
      : `今日 ${formatCount(usage.today_cloud_requests, uiLang)} 次（${formatCount(usage.today_cloud_tokens, uiLang)} Token）· 累计 ${formatCount(usage.total_cloud_requests, uiLang)} 次`
    : data.translation_store?.state === "not_opened"
      ? en
        ? "No usage yet"
        : "暂无用量（还没有翻译过）"
      : en
        ? "Unknown"
        : "未知";

  const fastlaneBlockReason = metrics.fastlaneEffective
    ? ""
    : coldStartBlockReason({
        localDeployed,
        localFirst: metrics.localFirst,
        hasAvailableCloud: metrics.hasAvailableCloud,
        en,
      });
  const coldStartView = deriveColdStartView(fastlaneBlockReason, en);

  return (
    <SettingGroup
      title={en ? "Translation" : "翻译默认"}
      description={
        en
          ? "Shared by the desktop app, browser extensions and T3 PowerTools."
          : "桌面端、浏览器扩展和 T3 PowerTools 共用。"
      }
    >
      {channelsError && visibleItems.has("cold_start_fastlane") ? (
        <div class="st-row-block-pad">
          <FaultBanner
            tone="attention"
            reason={
              en
                ? `Could not load channel routing state: ${channelsError}`
                : `无法读取渠道路由状态：${channelsError}`
            }
            action={{
              label: en ? "Retry" : "重试",
              onClick: () => void loadChannels(),
            }}
          />
        </div>
      ) : null}

      {visibleItems.has("default_target_lang") ? (
        <SettingRow
          title={en ? "Default target language" : "默认目标语言"}
          controlWidth="wide"
          error={langSave.error}
        >
          <div class="st-row-control-wrap wide">
            <SavedHint token={langSave.hintToken} lang={uiLang} />
            <span class="st-select-title-wrap" title={defaultTargetLang}>
              <Select
                value={defaultTargetLang}
                options={targetLangOptions}
                disabled={langSave.saving}
                onValueChange={handleTargetLang}
              />
            </span>
          </div>
        </SettingRow>
      ) : null}

      {visibleItems.has("cold_start_fastlane") ? (
        <SettingRow
          title={
            <span class="st-row-control-wrap">
              <span>{en ? "Cold-start fast lane" : "冷启动快通道"}</span>
              {coldStartView.tagLabel ? (
                <Tag tone="muted">{coldStartView.tagLabel}</Tag>
              ) : null}
            </span>
          }
          description={
            <span class="st-coldstart-desc">
              <span>{coldStartView.note}</span>
              {coldStartView.showChannelsLink ? (
                <Button
                  size="sm"
                  variant="ghost"
                  class="st-inline-link"
                  onClick={() => {
                    location.hash = "#channels";
                  }}
                >
                  {en ? "Adjust in Channels" : "去渠道页调整"}
                </Button>
              ) : null}
            </span>
          }
          error={fastlaneSave.error}
        >
          <div class="st-row-control-wrap">
            <SavedHint token={fastlaneSave.hintToken} lang={uiLang} />
            <Switch
              checked={fastlane}
              disabled={coldStartView.disabled || fastlaneSave.saving}
              onChange={handleFastlane}
            />
          </div>
        </SettingRow>
      ) : null}

      {visibleItems.has("cloud_usage") ? (
        <SettingRow
          title={en ? "Cloud usage" : "云端用量"}
          description={usageDesc}
          error={usageSave.error}
        >
          <div class="st-row-control-wrap">
            <SavedHint token={usageSave.hintToken} lang={uiLang} />
            <Menu
              label={en ? "More cloud usage actions" : "云端用量更多操作"}
              items={[
                {
                  key: "reset-usage",
                  label: en ? "Reset counters" : "计数清零",
                  danger: true,
                  disabled: resettingUsage || usageSave.saving,
                  onSelect: () => void handleResetUsage(),
                },
              ]}
            />
          </div>
        </SettingRow>
      ) : null}
    </SettingGroup>
  );
}
