import {
  Button,
  CopyField,
  Dialog,
  Select,
  TextInput,
  resolveError,
  type UiLang,
} from "@shared/design-system";
import type { CatalogAsset } from "../../types";
import { FaultBanner } from "../../ui/fault-banner";
import type { useLocalAssets } from "./assets-cache";
import { humanizeModelName } from "../../model-names";

type LocalAssetsHandle = ReturnType<typeof useLocalAssets>;

export function ModelRepoDialog({
  open,
  assets,
  activeRepo,
  uiLang,
  onClose,
}: {
  open: boolean;
  assets: LocalAssetsHandle;
  activeRepo: string;
  uiLang: UiLang;
  onClose: () => void;
}) {
  const en = uiLang === "en";
  return (
    <Dialog
      open={open}
      title={en ? "Add from Hugging Face" : "从 Hugging Face 仓库添加"}
      lang={uiLang}
      onClose={onClose}
    >
      {(requestCancel) => (
        <div class="lm-dialog-body">
          <Select
            label={en ? "Featured repository" : "精选仓库"}
            value={assets.selectedRepo}
            options={assets.repositories.map((r) => ({
              value: r.id,
              label: r.description ? `${r.id} — ${r.description}` : r.id,
            }))}
            onValueChange={(v) => {
              assets.setSelectedRepo(v);
              assets.setCustomRepo("");
            }}
          />
          <TextInput
            label={en ? "Custom repository (owner/repo)" : "自定义仓库（owner/repo）"}
            placeholder="Qwen/Qwen3-4B-GGUF"
            value={assets.customRepo}
            onValueInput={(v) => assets.setCustomRepo(v)}
          />
          {assets.assetErrors.models ? (
            <FaultBanner
              reason={resolveError(assets.assetErrors.models, uiLang).message}
              action={{
                label: en ? "Retry" : "重试",
                onClick: () =>
                  void assets.fetchAssets({ refresh: true, repository: activeRepo }),
              }}
            />
          ) : null}
          <div class="lm-dialog-foot">
            <Button variant="ghost" onClick={requestCancel}>
              {en ? "Cancel" : "取消"}
            </Button>
            <Button
              variant="primary"
              busy={assets.loading}
              onClick={async () => {
                const ok = await assets.fetchAssets({
                  refresh: true,
                  repository: activeRepo,
                });
                if (ok) onClose();
              }}
            >
              {en ? "Load" : "读取"}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

export function ModelDetailDialog({
  asset,
  activeRepo,
  uiLang,
  onClose,
}: {
  asset: CatalogAsset | null;
  activeRepo: string;
  uiLang: UiLang;
  onClose: () => void;
}) {
  const en = uiLang === "en";
  return (
    <Dialog
      open={Boolean(asset)}
      title={asset ? humanizeModelName(asset.id, uiLang) : ""}
      lang={uiLang}
      onClose={onClose}
    >
      {asset ? (
        <div class="lm-dialog-body">
          <CopyField
            label={en ? "File name / ID" : "文件名"}
            value={asset.id}
            lang={uiLang}
          />
          <CopyField
            label={en ? "Repository" : "仓库名"}
            value={asset.repository || activeRepo || (en ? "Unknown" : "未知")}
            lang={uiLang}
          />
          <CopyField
            label="SHA-256"
            value={asset.sha256 || (en ? "Unknown" : "未知")}
            lang={uiLang}
          />
          <CopyField
            label={en ? "Version" : "版本"}
            value={asset.version || (en ? "Unknown" : "未知")}
            lang={uiLang}
          />
        </div>
      ) : null}
    </Dialog>
  );
}
