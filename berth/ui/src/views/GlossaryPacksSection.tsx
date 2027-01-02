import { useState, type DragEvent, type ReactNode } from "react";
import {
  ExtButton,
  ExtDataTable,
  ExtEmptyState,
  ExtStageProgressBar,
  ExtStatusBadge,
  type ExtBannerError,
  type ExtensionFilesApi,
} from "@berth/ui-sdk";
import type { MistralApiClient } from "../api";
import { formatBytes, getLanguageLabel, toBannerError, toSuccessBanner } from "../helpers";
import type { TranslateFn } from "../i18n";
import type { PackSummary } from "../types";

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
  readonly onReload: () => Promise<void>;
}

export function GlossaryPacksSection({
  api,
  t,
  files,
  packs,
  onBanner,
  onReload,
}: GlossaryPacksSectionProps): ReactNode {
  const [importing, setImporting] = useState<boolean>(false);
  const [dragOver, setDragOver] = useState<boolean>(false);
  const [stageProgress, setStageProgress] = useState<{ loaded: number; total: number } | null>(null);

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
      onBanner(toSuccessBanner(t("glossary.packImportDone", { name: entry.name })));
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
      onBanner(toSuccessBanner(t("glossary.packImportDone", { name: file.name })));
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
          <div className="ms-row-between">
            <span className="ms-muted">{t("glossary.packDropHint")}</span>
            <ExtButton
              icon="upload"
              variant="primary"
              busy={importing}
              disabled={!files?.pick}
              onClick={() => void handlePickPack()}
            >
              {t("glossary.packPickBtn")}
            </ExtButton>
          </div>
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
          <ExtDataTable
            columns={[
              { key: "id", header: t("common.name"), width: "minmax(0, 28fr)", mono: true, render: (p) => p.id },
              {
                key: "lang",
                header: t("translate.targetLang"),
                width: "minmax(0, 18fr)",
                render: (p) => `${getLanguageLabel(p.source_lang, t)} → ${getLanguageLabel(p.target_lang, t)}`,
              },
              { key: "entries", header: t("cache.col.entries"), width: "minmax(0, 16fr)", mono: true, render: (p) => String(p.entries) },
              { key: "size", header: t("cache.col.bytes"), width: "minmax(0, 18fr)", mono: true, render: (p) => formatBytes(p.raw_bytes) },
              {
                key: "en",
                header: t("common.status"),
                width: "minmax(0, 20fr)",
                render: (p) => <ExtStatusBadge tone={p.enabled ? "ok" : "neutral"} label={p.enabled ? t("common.enabled") : t("common.disabled")} />,
              },
            ]}
            rows={[...packs]}
            getRowId={(p) => p.id}
            empty={<ExtEmptyState summary={t("common.empty")} />}
            rowActions={(p) => (
              <div className="ms-row">
                <ExtButton
                  variant="ghost"
                  onClick={() =>
                    void api.packConfigure({ id: p.id, enabled: !p.enabled })
                      .then(() => onReload())
                      .catch((err) => onBanner(toBannerError(err, t)))
                  }
                >
                  {p.enabled ? t("glossary.packDisable") : t("glossary.packEnable")}
                </ExtButton>
                {p.previous ? (
                  <ExtButton
                    variant="ghost"
                    onClick={() =>
                      void api.packRollback(p.id)
                        .then(() => onReload())
                        .catch((err) => onBanner(toBannerError(err, t)))
                    }
                  >
                    {t("glossary.packRollback")}
                  </ExtButton>
                ) : null}
                {p.staging ? (
                  <ExtButton
                    variant="ghost"
                    onClick={() =>
                      void api.packAbort(p.id)
                        .then(() => onReload())
                        .catch((err) => onBanner(toBannerError(err, t)))
                    }
                  >
                    {t("glossary.packAbort")}
                  </ExtButton>
                ) : null}
                <ExtButton
                  variant="danger"
                  onClick={() =>
                    void api.packDelete(p.id)
                      .then(() => onReload())
                      .catch((err) => onBanner(toBannerError(err, t)))
                  }
                >
                  {t("glossary.packDelete")}
                </ExtButton>
              </div>
            )}
          />
        </div>
      </div>
    </div>
  );
}
