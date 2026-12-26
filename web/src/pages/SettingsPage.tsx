import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Button, SearchInput } from "@shared/design-system";
import { humanizePlatform } from "../format";
import { t, toUiLang, type ManagerLocale } from "../i18n";
import { selectUpdateCard } from "../long-task";
import { pickOperation } from "../operation-labels";
import type { StatusResponse } from "../types";
import {
  formatVersionLabel,
  type UpdateCheckView,
} from "../update-check";
import { EmptyState, PageHeader, Tag } from "../ui/primitives";
import { StatusText } from "../ui/status-text";
import { AdvancedGroup } from "./settings/AdvancedGroup";
import { GeneralGroup } from "./settings/GeneralGroup";
import {
  SETTINGS_GROUPS,
  buildSettingsSearchIndex,
  pickActiveGroup,
  searchSettings,
  type SettingsGroupId,
  type SettingsItemId,
} from "./settings/model";
import { RuntimeGroup } from "./settings/RuntimeGroup";
import { StorageGroup } from "./settings/StorageGroup";
import { TranslationGroup } from "./settings/TranslationGroup";
import { UpdateGroup } from "./settings/UpdateGroup";
import "./settings/settings.css";

export type { UpdateCheckView } from "../update-check";

export function SettingsPage({
  data,
  locale,
  active: _active = true,
  themePreview,
  trayUpdateCheck,
  onRefresh,
  onLocaleSaved,
  onThemePreview,
  onManagerQuit: _onManagerQuit,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  /** 保留可选参数以兼容 App.tsx；术语表已移至词库页后不再使用。 */
  active?: boolean;
  themePreview?: "system" | "light" | "dark" | null;
  trayUpdateCheck: { result?: UpdateCheckView; error?: string } | null;
  onRefresh: (trace?: string) => Promise<void>;
  onLocaleSaved: (loc: ManagerLocale) => void;
  onThemePreview: (theme: "system" | "light" | "dark") => void;
  /** 保留可选参数以兼容 App.tsx；退出入口已移至侧栏底部。 */
  onManagerQuit?: () => void;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const pluginMode = Boolean(data.plugin_mode);

  const [searchQuery, setSearchQuery] = useState("");
  const [activeGroup, setActiveGroup] = useState<SettingsGroupId>("general");
  const [resetEpoch, setResetEpoch] = useState(0);
  const contentRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLDivElement>(null);
  const [freshCheck, setFreshCheck] = useState<{
    result: UpdateCheckView;
    checkedAt: number;
  } | null>(null);
  const [updateError, setUpdateError] = useState<{
    message: string;
    detail?: string;
  } | null>(null);

  const announceCheck = (res: UpdateCheckView) => {
    setFreshCheck({ result: res, checkedAt: Date.now() });
    setUpdateError(null);
  };

  useEffect(() => {
    if (!trayUpdateCheck) return;
    if (trayUpdateCheck.error) {
      setUpdateError({ message: trayUpdateCheck.error });
    } else if (trayUpdateCheck.result) {
      announceCheck(trayUpdateCheck.result);
    }
  }, [trayUpdateCheck]);

  const searchIndex = useMemo(
    () => buildSettingsSearchIndex({ pluginMode }),
    [pluginMode],
  );
  const searchResult = useMemo(
    () => searchSettings(searchQuery, searchIndex),
    [searchQuery, searchIndex],
  );
  const visibleGroups = useMemo(
    () => new Set<SettingsGroupId>(searchResult.groups),
    [searchResult.groups],
  );
  const visibleItems = useMemo(
    () => new Set<SettingsItemId>(searchResult.items),
    [searchResult.items],
  );

  const updateOp = pickOperation(data.operations, { kind: "update" });
  const updateCard = selectUpdateCard({
    op: updateOp,
    check: freshCheck
      ? {
          available: freshCheck.result.available,
          version: freshCheck.result.available
            ? freshCheck.result.manifest?.version
            : freshCheck.result.current,
          checkedAt: freshCheck.checkedAt,
        }
      : null,
    currentVersion: data.version,
  });
  const updatePendingRestart = updateCard.kind === "pending_restart";
  const readyLabel = updatePendingRestart ? updateCard.version : "";
  const availableLabel =
    updateCard.kind === "available"
      ? updateCard.version
      : freshCheck?.result.available
        ? formatVersionLabel(freshCheck.result.manifest?.version)
        : "";
  const currentVersionLabel = formatVersionLabel(data.version) || (en ? "Unknown" : "未知");
  const platformLabel = humanizePlatform(data.platform, uiLang);

  const scrollToGroup = (groupId: SettingsGroupId) => {
    setActiveGroup(groupId);
    const el = document.getElementById(`settings-group-${groupId}`);
    if (!el) return;
    const behavior: ScrollBehavior =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth";
    const scroller = el.closest(".mg-main-scroll");
    if (searchResult.groups[0] === groupId && scroller) {
      scroller.scrollTo({ top: 0, behavior });
      return;
    }
    el.scrollIntoView({ behavior, block: "start" });
  };

  useEffect(() => {
    if (searchResult.isFiltering && searchResult.groups.length > 0) {
      if (!visibleGroups.has(activeGroup)) {
        setActiveGroup(searchResult.groups[0]);
      }
    }
  }, [searchResult.isFiltering, searchResult.groups, visibleGroups, activeGroup]);

  useEffect(() => {
    if (!_active) return;
    const scroller = contentRef.current?.closest(".mg-main-scroll") as HTMLElement | null;
    if (!scroller) return;

    let rafId = 0;
    const syncActiveGroup = () => {
      rafId = 0;
      const scrollerRect = scroller.getBoundingClientRect();
      const groupTops = searchResult.groups
        .map((id) => {
          const el = document.getElementById(`settings-group-${id}`);
          if (!el) return null;
          return {
            id,
            top: el.getBoundingClientRect().top - scrollerRect.top + scroller.scrollTop,
          };
        })
        .filter((item): item is { id: SettingsGroupId; top: number } => item !== null);
      const navEl = navRef.current;
      const isStackedNav = Boolean(
        navEl &&
          window.matchMedia?.("(max-width: 900px)").matches,
      );
      const threshold = isStackedNav && navEl
        ? Math.max(96, Math.round(navEl.getBoundingClientRect().height + 24))
        : 96;
      const next = pickActiveGroup(
        groupTops,
        scroller.scrollTop,
        scroller.clientHeight,
        threshold,
        scroller.scrollHeight,
      );
      if (next) {
        setActiveGroup((prev) => (prev === next ? prev : next));
      }
    };

    const scheduleSync = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(syncActiveGroup);
    };

    syncActiveGroup();
    scroller.addEventListener("scroll", scheduleSync, { passive: true });
    window.addEventListener("resize", scheduleSync);
    return () => {
      scroller.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [_active, searchResult.groups]);

  return (
    <section class="panel mg-section">
      <PageHeader
        title={t(locale, "navSettings")}
        meta={
          <>
            <Tag>{currentVersionLabel}</Tag>
            <span>{platformLabel}</span>
            {updatePendingRestart ? (
              <StatusText
                state="attention"
                label={
                  en
                    ? `${readyLabel || "Update"} ready to restart`
                    : `${readyLabel ? `${readyLabel} ` : ""}更新已就绪`
                }
                lang={uiLang}
              />
            ) : availableLabel ? (
              <StatusText
                state="active"
                label={
                  en
                    ? `${availableLabel} available`
                    : `可更新到 ${availableLabel}`
                }
                lang={uiLang}
              />
            ) : null}
          </>
        }
      />

      <div class="st-layout">
        <div class="st-nav" ref={navRef}>
          <div class="st-search-bar">
            <SearchInput
              value={searchQuery}
              onValueInput={setSearchQuery}
              placeholder={en ? "Search settings…" : "搜索设置"}
              en={en}
            />
          </div>
          <nav class="st-nav-list" aria-label={en ? "Settings groups" : "设置分组"}>
            {SETTINGS_GROUPS.map((group) => {
              const matched = visibleGroups.has(group.id);
              const isActive = activeGroup === group.id;
              return (
                <Button
                  key={group.id}
                  size="sm"
                  variant="ghost"
                  class="st-nav-item"
                  disabled={searchResult.isFiltering && !matched}
                  aria-current={isActive ? "true" : undefined}
                  onClick={() => scrollToGroup(group.id)}
                >
                  {en ? group.labelEn : group.labelZh}
                </Button>
              );
            })}
          </nav>
        </div>

        <div class="st-content" ref={contentRef}>
          {searchResult.isFiltering && searchResult.groups.length === 0 ? (
            <EmptyState
              compact
              title={en ? "No matching settings" : "没有匹配的设置"}
            >
              {en
                ? "Try another keyword or clear the search box."
                : "换个关键词试试，或清空搜索框。"}
            </EmptyState>
          ) : (
            <>
              {visibleGroups.has("general") ? (
                <div
                  id="settings-group-general"
                  class="st-group-anchor"
                  data-group="general"
                >
                  <GeneralGroup
                    data={data}
                    locale={locale}
                    themePreview={themePreview}
                    visibleItems={visibleItems}
                    onRefresh={onRefresh}
                    onLocaleSaved={onLocaleSaved}
                    onThemePreview={onThemePreview}
                    resetEpoch={resetEpoch}
                  />
                </div>
              ) : null}

              {visibleGroups.has("translation") ? (
                <div
                  id="settings-group-translation"
                  class="st-group-anchor"
                  data-group="translation"
                >
                  <TranslationGroup
                    data={data}
                    locale={locale}
                    visibleItems={visibleItems}
                    onRefresh={onRefresh}
                    resetEpoch={resetEpoch}
                  />
                </div>
              ) : null}

              {visibleGroups.has("runtime") ? (
                <div
                  id="settings-group-runtime"
                  class="st-group-anchor"
                  data-group="runtime"
                >
                  <RuntimeGroup
                    data={data}
                    locale={locale}
                    visibleItems={visibleItems}
                    onRefresh={onRefresh}
                    resetEpoch={resetEpoch}
                  />
                </div>
              ) : null}

              {visibleGroups.has("storage") ? (
                <div
                  id="settings-group-storage"
                  class="st-group-anchor"
                  data-group="storage"
                >
                  <StorageGroup
                    data={data}
                    locale={locale}
                    visibleItems={visibleItems}
                    onRefresh={onRefresh}
                  />
                </div>
              ) : null}

              {visibleGroups.has("update") ? (
                <div
                  id="settings-group-update"
                  class="st-group-anchor"
                  data-group="update"
                >
                  <UpdateGroup
                    data={data}
                    locale={locale}
                    visibleItems={visibleItems}
                    updateOp={updateOp}
                    updateCard={updateCard}
                    freshCheck={freshCheck}
                    updateError={updateError}
                    onSetUpdateError={setUpdateError}
                    onAnnounceCheck={announceCheck}
                    onRefresh={onRefresh}
                  />
                </div>
              ) : null}

              {visibleGroups.has("advanced") ? (
                <div
                  id="settings-group-advanced"
                  class="st-group-anchor"
                  data-group="advanced"
                >
                  <AdvancedGroup
                    data={data}
                    locale={locale}
                    visibleItems={visibleItems}
                    onRefresh={onRefresh}
                    onLocaleSaved={onLocaleSaved}
                    onThemePreview={onThemePreview}
                    onResetComplete={() => setResetEpoch((v) => v + 1)}
                    resetEpoch={resetEpoch}
                  />
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
