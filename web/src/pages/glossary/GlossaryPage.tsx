import type { JSX } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  FeedbackBanner,
  IconPlus,
  IconUpload,
  feedbackStore,
  runTracked,
  toast,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../../api";
import type { GlossaryListResponse } from "../../glossary-view";
import { toUiLang, type ManagerLocale } from "../../i18n";
import { pickOperation } from "../../operation-labels";
import type { RouteId, StatusResponse } from "../../types";
import { PageTabs, type PageTab } from "../../ui/page-tabs";
import { PageHeader } from "../../ui/primitives";
import { CurateTab } from "./CurateTab";
import { PacksTab } from "./PacksTab";
import { RevisionsTab } from "./RevisionsTab";
import { TermsTab } from "./TermsTab";
import {
  getStatusPendingGlossary,
  resolveGlossaryHeaderAction,
  resolveGlossaryTab,
  type GlossaryTabKey,
  type RevisionItem,
} from "./glossary-page-view";
import { useCurateConfig } from "./useCurateConfig";
import "./glossary.css";

export function GlossaryPage(props: {
  data: StatusResponse;
  subPath: string;
  locale: ManagerLocale;
  active: boolean;
  onRefresh: () => Promise<void>;
  onNavigate: (route: RouteId, subPath?: string) => void;
}): JSX.Element {
  const { data, subPath, locale, active, onRefresh, onNavigate } = props;
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const targetLang = data.settings.default_target_lang || "zh-CN";
  const tab = resolveGlossaryTab(subPath);

  const [resp, setResp] = useState<GlossaryListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [revisions, setRevisions] = useState<RevisionItem[]>([]);
  const [addTermOpen, setAddTermOpen] = useState(false);
  const [addRevOpen, setAddRevOpen] = useState(false);
  const [importPackOpen, setImportPackOpen] = useState(false);

  const curateState = useCurateConfig({
    uiLang,
    active,
    inCurateTab: tab === "curate",
  });

  const loadGlossary = useCallback(
    async (options?: { silent?: boolean }) => {
      try {
        const qs = new URLSearchParams({ target_lang: targetLang });
        const result = await api<GlossaryListResponse>(
          `/api/v1/glossary?${qs.toString()}`,
          undefined,
          { silent: options?.silent },
        );
        setResp(result);
        curateState.syncFromServer(result.curate_config);
      } catch (err) {
        feedbackStore.reportError("glossary", err, uiLang);
      } finally {
        setLoading(false);
      }
    },
    [targetLang, uiLang, curateState.syncFromServer],
  );

  const loadRevisions = useCallback(async (options?: { silent?: boolean }) => {
    try {
      const res = await api<{ revisions: RevisionItem[] }>(
        "/api/v1/revisions?limit=100",
        undefined,
        { silent: options?.silent },
      );
      setRevisions(res.revisions || []);
    } catch {
      // non-fatal background refresh
    }
  }, []);

  useEffect(() => {
    void loadGlossary({ silent: true });
  }, [loadGlossary]);

  useEffect(() => {
    void loadRevisions({ silent: true });
  }, [loadRevisions]);

  const prevActiveRef = useRef(active);
  useEffect(() => {
    if (!prevActiveRef.current && active) {
      void Promise.all([loadGlossary({ silent: true }), loadRevisions({ silent: true })]);
    }
    prevActiveRef.current = active;
  }, [active, loadGlossary, loadRevisions]);

  const curateOp = pickOperation(data.operations || [], { kind: "glossary_curate" });
  const curateRunning = curateOp?.state === "running";
  const prevRunningRef = useRef(false);
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = curateRunning;
    if (
      (wasRunning && !curateRunning) ||
      (curateOp && (curateOp.state === "success" || curateOp.state === "failed"))
    ) {
      void loadGlossary({ silent: true });
    }
  }, [curateOp?.id, curateOp?.state, curateRunning, loadGlossary]);

  const packs = data.translation_store?.pack_list || [];
  const pendingCount = resp?.counts?.pending ?? getStatusPendingGlossary(data);
  const revisionCount = data.translation_store?.revisions ?? revisions.length;

  const tabs: PageTab<GlossaryTabKey>[] = useMemo(
    () => [
      {
        key: "terms",
        label: en ? "Terms" : "术语表",
        count: pendingCount > 0 ? pendingCount : undefined,
        tone: "attention",
      },
      {
        key: "revisions",
        label: en ? "Revisions" : "人工修订",
        count: revisionCount > 0 ? revisionCount : undefined,
      },
      {
        key: "packs",
        label: en ? "Packs" : "离线词库包",
        count: packs.length > 0 ? packs.length : undefined,
      },
      {
        key: "curate",
        label: en ? "Auto-curate" : "自动整理",
      },
    ],
    [en, pendingCount, revisionCount, packs.length],
  );

  const handleTriggerPackImport = () => {
    if (isDesktopMode) {
      void runTracked({ key: "glossary:import-pack", scope: "glossary", lang: uiLang }, async () => {
        const m = await nativeCommand<{ id?: string; version?: number } | null>("import-pack");
        if (!m) return;
        await onRefresh();
        toast(
          en
            ? `Imported dictionary pack ${m.id} v${m.version}.`
            : `已导入词库包 ${m.id} v${m.version}。`,
          "success",
          { dedupeKey: "glossary:action" },
        );
      });
      return;
    }
    setImportPackOpen(true);
  };

  const headerActionLabel = resolveGlossaryHeaderAction(tab, en, {
    packsEmpty: packs.length === 0,
  });
  const handleHeaderAction = () => {
    if (tab === "terms") {
      setAddTermOpen(true);
    } else if (tab === "revisions") {
      setAddRevOpen(true);
    } else if (tab === "packs") {
      handleTriggerPackImport();
    }
  };

  return (
    <section class="panel mg-section glp-page">
      <PageHeader
        title={en ? "Glossary" : "词库与术语"}
        description={
          en
            ? "Priority: Revisions › Offline packs › Glossary › Model translation"
            : "决定特定词怎么翻：人工修订 › 离线词库包 › 术语表 › 模型翻译"
        }
        actions={
          headerActionLabel ? (
            <Button
              size="sm"
              variant="primary"
              icon={tab === "packs" ? <IconUpload size={14} /> : <IconPlus size={14} />}
              onClick={handleHeaderAction}
            >
              {headerActionLabel}
            </Button>
          ) : undefined
        }
      />

      <PageTabs
        tabs={tabs}
        value={tab}
        onSelect={(key) => onNavigate("glossary", key)}
        label={en ? "Glossary sections" : "词库与术语分页"}
      />

      <FeedbackBanner scope="glossary" lang={uiLang} />

      <div hidden={tab !== "terms"}>
        <TermsTab
          targetLang={targetLang}
          resp={resp}
          loading={loading}
          curateOp={curateOp}
          uiLang={uiLang}
          addOpen={addTermOpen}
          onAddOpenChange={setAddTermOpen}
          onReload={() => loadGlossary({ silent: true })}
          onRefreshStatus={onRefresh}
        />
      </div>

      <div hidden={tab !== "revisions"}>
        <RevisionsTab
          revisions={revisions}
          totalCount={revisionCount}
          targetLang={targetLang}
          uiLang={uiLang}
          addOpen={addRevOpen}
          onAddOpenChange={setAddRevOpen}
          onReloadRevisions={() => loadRevisions({ silent: true })}
          onRefreshStatus={onRefresh}
        />
      </div>

      <div hidden={tab !== "packs"}>
        <PacksTab
          packs={packs}
          uiLang={uiLang}
          importOpen={importPackOpen}
          onImportOpenChange={setImportPackOpen}
          onTriggerImport={handleTriggerPackImport}
          onRefreshStatus={onRefresh}
        />
      </div>

      <div hidden={tab !== "curate"}>
        <CurateTab
          resp={resp}
          curateOp={curateOp}
          curateCfg={curateState.curateCfg}
          saveStatus={curateState.saveStatus}
          saveError={curateState.saveError}
          savedToken={curateState.savedToken}
          uiLang={uiLang}
          onUpdateConfig={curateState.updateCurateConfig}
          onRetrySave={curateState.retrySave}
          onReload={() => loadGlossary({ silent: true })}
          onRefreshStatus={onRefresh}
        />
      </div>
    </section>
  );
}
