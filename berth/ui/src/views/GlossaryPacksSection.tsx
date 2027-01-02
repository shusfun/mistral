import { useMemo, useState, type DragEvent, type ReactNode } from "react";
import {
  ExtAnchoredMenu,
  ExtButton,
  ExtDataTable,
  ExtEmptyState,
  ExtStageProgressBar,
  ExtStatusBadge,
  ExtToolbar,
  ExtToolbarSpacer,
  type ExtAnchoredMenuItem,
  type ExtBannerError,
  type ExtDataTableSort,
  type ExtMenuAnchorPoint,
  type ExtensionFilesApi,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import { formatBytes, getLanguageLabel, toBannerError, type NotifyToast } from "../helpers";
import type { TranslateFn } from "../i18n";
import type { PackSummary } from "../types";
import { GlossaryRowMenuButton } from "./GlossaryDialogs";

const MAX_PACK_BYTES = 256 * 1024 * 1024;

function isPackFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".jsonl") || lower.endsWith(".gz") || lower.endsWith(".jsonl.gz");
}

export interface GlossaryPacksSectionProps {
  readonly api: MistralApiClient;
  readonly t: TranslateFn;
  readonly files?: ExtensionFilesApi;
  readonly packs: readonly PackSummary[];
  readonly onBanner: (banner: ExtBannerError | null) => void;
  readonly onToast?: NotifyToast;
  readonly onReload: () => Promise<void>;
}

export function GlossaryPacksSection({
  api,
  t,
  files,
  packs,
  onBanner,
  onToast,
  onReload,
}: GlossaryPacksSectionProps): ReactNode {
  const [importing, setImporting] = useState<boolean>(false);
  const [dragOver, setDragOver] = useState<boolean>(false);
  const [stageProgress, setStageProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [sort, setSort] = useState<ExtDataTableSort>({ key: "id", dir: "asc" });
  const [menuState, setMenuState] = useState<{ anchor: ExtMenuAnchorPoint; pack: PackSummary } | null>(null);

  const sortedPacks = useMemo(() => {
    const dir = sort.dir === "desc" ? -1 : 1;
    return [...packs].sort((a, b) => {
      switch (sort.key) {
        case "lang":
          return `${a.source_lang}->${a.target_lang}`.localeCompare(`${b.source_lang}->${b.target_lang}`) * dir;
        case "entries":
          return (a.entries - b.entries) * dir;
        case "size":
          return (a.raw_bytes - b.raw_bytes) * dir;
        case "en":
          return (Number(a.enabled) - Number(b.enabled)) * dir;
        default:
          return a.id.localeCompare(b.id) * dir;
      }
    });
  }, [packs, sort]);

  const handlePickPack = async () => {
    if (!files?.pick) {
      onBanner({ kind: "business", message: t("translate.hostFilesUnavailable") });
      return;
    }
    try {
      const picked = await files.pick({
        mode: "file",
        title: t("glossary.packPickBtn"),
        scope: "glossary-pack",
        filters: [{ displayName: "Glossary Pack", pattern: "*.jsonl;*.gz" }],
      });
      const entry = picked.entries[0];
      if (!entry) return;
      if (!isPackFileName(entry.name)) {
        onBanner({ kind: "business", message: t("glossary.packInvalidExt") });
        return;
      }
      if (entry.size <= 0 || entry.size > MAX_PACK_BYTES) {
        onBanner({ kind: "business", message: t("glossary.packTooLarge") });
        return;
      }
      setImporting(true);
      onBanner(null);
      await api.packImport({ path: entry.path, source: entry.name });
      onToast?.(t("glossary.packImportDone", { name: entry.name }), "ok");
      await onReload();
    } catch (err) {
      onBanner(toBannerError(err, t));
    } finally {
      setImporting(false);
    }
  };

  const handleDropPack = async (ev: DragEvent<HTMLDivElement>) => {
    ev.preventDefault();
    setDragOver(false);
    const file = ev.dataTransfer.files[0];
    if (!file) return;
    if (!isPackFileName(file.name)) {
      onBanner({ kind: "business", message: t("glossary.packInvalidExt") });
      return;
    }
    if (file.size <= 0 || file.size > MAX_PACK_BYTES) {
      onBanner({ kind: "business", message: t("glossary.packTooLarge") });
      return;
    }
    if (!files?.stage) {
      onBanner({ kind: "business", message: t("translate.hostFilesUnavailable") });
      return;
    }
    setImporting(true);
    onBanner(null);
    let stagedId: string | null = null;
    try {
      setStageProgress({ loaded: 0, total: file.size });
      const staged = await files.stage(file, {
        name: file.name,
        onProgress: (p) => setStageProgress(p),
      });
      stagedId = staged.stageId;
      setStageProgress(null);
      await api.packImport({ path: staged.path, source: file.name });
      onToast?.(t("glossary.packImportDone", { name: file.name }), "ok");
      await onReload();
    } catch (err) {
      onBanner(toBannerError(err, t));
    } finally {
      setStageProgress(null);
      if (stagedId && files.releaseStaged) {
        void files.releaseStaged(stagedId).catch(() => {});
      }
      setImporting(false);
    }
  };

  const buildPackMenuItems = (pack: PackSummary): ExtAnchoredMenuItem[] => {
    const items: ExtAnchoredMenuItem[] = [];
    if (pack.previous) {
      items.push({
        label: t("glossary.packRollback"),
        icon: "restore",
        action: () => {
          void api.packRollback(pack.id)
            .then(() => onReload())
            .catch((err) => onBanner(toBannerError(err, t)));
        },
      });
    }
    if (pack.staging) {
      items.push({
        label: t("glossary.packAbort"),
        icon: "close",
        action: () => {
          void api.packAbort(pack.id)
            .then(() => onReload())
            .catch((err) => onBanner(toBannerError(err, t)));
        },
      });
    }
    items.push({
      label: t("glossary.packDelete"),
      icon: "trash",
      danger: true,
      dividerBefore: items.length > 0,
      action: () => {
        void api.packDelete(pack.id)
          .then(() => onReload())
          .catch((err) => onBanner(toBannerError(err, t)));
      },
    });
    return items;
  };

  return (
    <div className="ms-stack">
      <div className="ms-card">
        <div
          className={dragOver ? "ms-dropzone ms-dropzone-active" : "ms-dropzone"}
          onDragOver={(ev) => {
            ev.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(ev) => void handleDropPack(ev)}
        >
          <ExtToolbar ariaLabel={t("glossary.tab.packs")}>
            <span className="ms-muted">{t("glossary.packDropHint")}</span>
            <ExtToolbarSpacer />
            <ExtButton
              icon="upload"
              variant="primary"
              busy={importing}
              disabled={!files?.pick}
              onClick={() => void handlePickPack()}
            >
              {t("glossary.packPickBtn")}
            </ExtButton>
          </ExtToolbar>
          {stageProgress ? (
            <ExtStageProgressBar
              total={Math.max(1, stageProgress.total)}
              done={stageProgress.loaded}
              label={t("glossary.packUploading")}
            />
          ) : null}
        </div>
      </div>

      <div className="ms-card">
        <div className="ms-table-wrap">
          <ExtDataTable<PackSummary>
            ariaLabel={t("glossary.tab.packs")}
            columns={[
              {
                key: "id",
                header: t("common.name"),
                width: "minmax(0, 28fr)",
                mono: true,
                sortValue: (p) => p.id,
                render: (p) => p.id,
              },
              {
                key: "lang",
                header: t("translate.targetLang"),
                width: "minmax(0, 18fr)",
                sortValue: (p) => `${p.source_lang}->${p.target_lang}`,
                render: (p) => `${getLanguageLabel(p.source_lang, t)} → ${getLanguageLabel(p.target_lang, t)}`,
              },
              {
                key: "entries",
                header: t("cache.col.entries"),
                width: "minmax(0, 16fr)",
                mono: true,
                sortValue: (p) => p.entries,
                render: (p) => String(p.entries),
              },
              {
                key: "size",
                header: t("cache.col.bytes"),
                width: "minmax(0, 18fr)",
                mono: true,
                sortValue: (p) => p.raw_bytes,
                render: (p) => formatBytes(p.raw_bytes),
              },
              {
                key: "en",
                header: t("common.status"),
                width: "minmax(0, 20fr)",
                sortValue: (p) => (p.enabled ? 1 : 0),
                render: (p) => (
                  <ExtStatusBadge
                    tone={p.enabled ? "ok" : "neutral"}
                    label={p.enabled ? t("common.enabled") : t("common.disabled")}
                  />
                ),
              },
            ]}
            rows={sortedPacks}
            getRowId={(p) => p.id}
            sort={sort}
            onSortChange={setSort}
            hideHeaderWhenEmpty
            rowActionsReveal="hover"
            empty={<ExtEmptyState summary={t("common.empty")} />}
            rowActions={(p) => (
              <div className="ms-row">
                <ExtButton
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    void api.packConfigure({ id: p.id, enabled: !p.enabled })
                      .then(() => onReload())
                      .catch((err) => onBanner(toBannerError(err, t)))
                  }
                >
                  {p.enabled ? t("glossary.packDisable") : t("glossary.packEnable")}
                </ExtButton>
                <GlossaryRowMenuButton
                  label={t("common.moreActions")}
                  expanded={menuState?.pack.id === p.id}
                  onOpen={(anchor) => setMenuState({ anchor, pack: p })}
                />
              </div>
            )}
          />
        </div>
      </div>

      {menuState ? (
        <ExtAnchoredMenu
          anchor={menuState.anchor}
          label={t("common.moreActions")}
          size="compact"
          items={buildPackMenuItems(menuState.pack)}
          onClose={() => setMenuState(null)}
        />
      ) : null}
    </div>
  );
}
