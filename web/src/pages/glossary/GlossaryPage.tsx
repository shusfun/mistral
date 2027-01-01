import "./glossary.css";
import { useState } from "preact/hooks";
import { Button, FeedbackBanner, IconUpload } from "@shared/design-system";
import { toUiLang, type ManagerLocale } from "../../i18n";
import type { StatusResponse } from "../../types";
import { PageHeader } from "../../ui/primitives";
import { PacksTab } from "./PacksTab";

/**
 * 二阶段暂留回退页：仅承载 Berth 原生页尚未支持的大词库包文件上传（POST /api/v1/packs/import）。
 * 术语表、人工修订、自动整理与词库包启停/回滚/删除均由 Berth 原生页托管。
 */
export function GlossaryPage({
  data,
  locale,
  onRefresh,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  onRefresh: () => Promise<void>;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const [importPackOpen, setImportPackOpen] = useState(false);
  const packs = data.translation_store?.pack_list || [];

  return (
    <section class="panel mg-section glp-page">
      <PageHeader
        title={en ? "Dictionary Pack Upload" : "离线词库包上传"}
        description={
          en
            ? "Upload .jsonl or .gz offline dictionary packs (up to 256 MiB). Manage terms, revisions, and pack toggles in the Berth native page."
            : "上传 .jsonl 或 .gz 离线词库包（最高 256 MiB）。术语表、人工修订与词库包管理请在 Berth 原生页操作。"
        }
        actions={
          <Button
            size="sm"
            variant="primary"
            icon={<IconUpload size={14} />}
            onClick={() => setImportPackOpen(true)}
          >
            {en ? "Import pack" : "导入词库包"}
          </Button>
        }
      />

      <FeedbackBanner scope="glossary" lang={uiLang} />

      <PacksTab
        packs={packs}
        uiLang={uiLang}
        importOpen={importPackOpen}
        onImportOpenChange={setImportPackOpen}
        onTriggerImport={() => setImportPackOpen(true)}
        onRefreshStatus={onRefresh}
      />
    </section>
  );
}
