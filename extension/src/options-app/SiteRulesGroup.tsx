import { useState } from "preact/hooks";
import {
  Button,
  DataList,
  IconPlus,
  IconTrash,
  Select,
  SettingGroup,
  Switch,
  TextInput,
  confirmAction,
  feedbackStore,
  runTracked,
  toast,
  useFeedbackStore,
  type UiLang,
} from "@shared/design-system";
import type { SiteRule } from "../types";
import { resolvePageError } from "../inpage/errors-lite";
import { formatRoutingLabel } from "./format-labels";
import { grantOriginsOnce, runTracedUiOp, scopedRpc } from "./rpc";
import type { SettingsView } from "./types";

export function SiteRulesGroup({
  config,
  onSavedConfig,
  lang,
}: {
  config: SettingsView;
  onSavedConfig: (next: SettingsView) => void;
  lang: UiLang;
}) {
  const store = useFeedbackStore();
  const en = lang === "en";

  const [siteOrigin, setSiteOrigin] = useState("");
  const [siteBehavior, setSiteBehavior] =
    useState<NonNullable<SiteRule["mode"]>>("auto");
  const [siteDisplay, setSiteDisplay] = useState<"" | "chinese" | "bilingual">(
    "",
  );
  const [siteRouting, setSiteRouting] = useState<
    "" | "local-first" | "local-only" | "cloud-only"
  >("");
  const [siteSourceLang, setSiteSourceLang] = useState("");
  const [siteArticleOnly, setSiteArticleOnly] = useState(false);
  const [siteSkipSelector, setSiteSkipSelector] = useState("");
  const [lastRemovedSite, setLastRemovedSite] = useState<{
    origin: string;
    rule: SiteRule;
  } | null>(null);

  const siteEntries = Object.entries(config.siteRules || {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );

  const handleSaveSiteRule = () =>
    runTracked(
      { key: "reading:site-save", scope: "reading", lang },
      async () => {
        let normalizedOrigin: string;
        try {
          const u = new URL(siteOrigin.trim());
          if (u.protocol !== "http:" && u.protocol !== "https:") {
            throw new Error("INVALID_SITE_URL");
          }
          normalizedOrigin = u.origin;
        } catch {
          feedbackStore.setBanner("reading", {
            tone: "error",
            message: resolvePageError("INVALID_SITE_URL", lang).message,
            autoDismissMs: 0,
          });
          return;
        }
        const trimmedSelector = siteSkipSelector.trim();
        if (trimmedSelector) {
          try {
            document.createDocumentFragment().querySelector(trimmedSelector);
          } catch {
            feedbackStore.setBanner("reading", {
              tone: "error",
              message: resolvePageError("INVALID_SELECTOR", lang).message,
              autoDismissMs: 0,
            });
            return;
          }
        }
        const rule: SiteRule = {
          mode: siteBehavior,
          ...(siteDisplay ? { display: siteDisplay } : {}),
          ...(siteRouting ? { routing: siteRouting } : {}),
          ...(siteSourceLang.trim()
            ? { sourceLang: siteSourceLang.trim() }
            : {}),
          ...(siteArticleOnly ? { articleOnly: true } : {}),
          ...(trimmedSelector ? { skipSelector: trimmedSelector } : {}),
        };
        await runTracedUiOp("site-rule-save", async (t) => {
          if (siteBehavior === "auto") {
            await grantOriginsOnce([normalizedOrigin], t);
          }
          const rpc = scopedRpc(t);
          await rpc.send("SAVE_SITE_RULE", { origin: normalizedOrigin, rule });
          onSavedConfig(await rpc.send<SettingsView>("PRIVATE"));
        });
        setSiteOrigin("");
        setSiteSkipSelector("");
        setSiteSourceLang("");
        setSiteArticleOnly(false);
        setSiteDisplay("");
        setSiteRouting("");
        toast(
          en
            ? `Saved site rule for ${normalizedOrigin}.`
            : `已保存网站规则：${normalizedOrigin}`,
          "success",
        );
      },
    );

  // Q-48: Confirm before deleting site rule AND retain undo snapshot!
  const handleRemoveSite = async (origin: string, existingRule: SiteRule) => {
    const ok = await confirmAction({
      message: en
        ? `Remove custom rule for ${origin}?`
        : `确定移除 ${origin} 的站点翻译规则吗？`,
      lang,
    });
    if (!ok) return;
    await runTracked(
      { key: `site:remove:${origin}`, scope: "reading", lang },
      async () => {
        await runTracedUiOp("remove-site", async (t) => {
          const rpc = scopedRpc(t);
          await rpc.send("REMOVE_SITE", { origin });
          onSavedConfig(await rpc.send<SettingsView>("PRIVATE"));
        });
        setLastRemovedSite({ origin, rule: existingRule });
        toast(
          en ? `Removed rule for ${origin}.` : `已移除 ${origin} 的规则。`,
          "info",
        );
      },
    );
  };

  return (
    <SettingGroup
      title={en ? "Per-Site Rules" : "网站专属规则"}
      padded
      actions={
        lastRemovedSite ? (
          <Button
            size="sm"
            variant="ghost"
            busy={store.isBusy("reading:site-undo")}
            onClick={() =>
              void runTracked(
                { key: "reading:site-undo", scope: "reading", lang },
                async () => {
                  const snap = lastRemovedSite;
                  await runTracedUiOp("undo-remove-site", async (t) => {
                    const rpc = scopedRpc(t);
                    await rpc.send("SAVE_SITE_RULE", snap);
                    onSavedConfig(await rpc.send<SettingsView>("PRIVATE"));
                  });
                  // Clear undo snapshot only after restoration succeeds (E-11).
                  setLastRemovedSite(null);
                  toast(
                    en ? `Restored ${snap.origin}.` : `已恢复 ${snap.origin}`,
                    "success",
                  );
                },
              )
            }
          >
            {en ? "Undo remove" : `撤销移除（${lastRemovedSite.origin}）`}
          </Button>
        ) : null
      }
    >
      <div class="grid">
        <TextInput
          label={en ? "Website URL" : "网站域名或地址"}
          type="url"
          placeholder="https://news.ycombinator.com"
          value={siteOrigin}
          onValueInput={(v) => setSiteOrigin(v)}
        />
        <Select
          label={en ? "Behavior" : "触发行为"}
          value={siteBehavior}
          options={[
            { value: "auto", label: en ? "Auto-translate" : "打开自动翻译" },
            {
              value: "never",
              label: en ? "Never translate" : "永不自动翻译",
            },
            {
              value: "default",
              label: en ? "Manual + overrides" : "手动触发（仅覆盖参数）",
            },
          ]}
          onValueChange={(v) =>
            setSiteBehavior(v as NonNullable<SiteRule["mode"]>)
          }
        />
        <Select
          label={en ? "Display" : "显示方式"}
          value={siteDisplay}
          options={[
            { value: "", label: en ? "Global default" : "跟随全局" },
            { value: "chinese", label: en ? "Translated" : "仅译文" },
            { value: "bilingual", label: en ? "Bilingual" : "双语对照" },
          ]}
          onValueChange={(v) =>
            setSiteDisplay(v as "" | "chinese" | "bilingual")
          }
        />
        <Select
          label={en ? "Routing" : "调用策略"}
          value={siteRouting}
          options={[
            { value: "", label: en ? "Global default" : "跟随全局" },
            {
              value: "local-first",
              label: formatRoutingLabel("local-first", lang),
            },
            {
              value: "local-only",
              label: formatRoutingLabel("local-only", lang),
            },
            {
              value: "cloud-only",
              label: formatRoutingLabel("cloud-only", lang),
            },
          ]}
          onValueChange={(v) =>
            setSiteRouting(
              v as "" | "local-first" | "local-only" | "cloud-only",
            )
          }
        />
        <TextInput
          label={en ? "Source language" : "指定源语言（可选）"}
          placeholder={
            en ? "e.g. en (blank = auto)" : "如 en（留空自动检测）"
          }
          value={siteSourceLang}
          onValueInput={(v) => setSiteSourceLang(v)}
        />
        <TextInput
          label={en ? "Skip CSS selector" : "跳过选择器（可选）"}
          placeholder=".code-viewer, .math"
          value={siteSkipSelector}
          onValueInput={(v) => setSiteSkipSelector(v)}
        />
      </div>

      <Switch
        checked={siteArticleOnly}
        onChange={(v) => setSiteArticleOnly(v)}
        label={
          en ? "Main article body only" : "仅翻译正文（跳过导航、侧栏与页脚）"
        }
      />

      <div class="actions" style={{ marginBottom: "12px" }}>
        <Button
          icon={<IconPlus size={14} />}
          busy={store.isBusy("reading:site-save")}
          onClick={handleSaveSiteRule}
        >
          {en ? "Save Site Rule" : "保存网站规则"}
        </Button>
      </div>

      <DataList
        items={siteEntries}
        getKey={([origin]) => origin}
        emptyMessage={
          en
            ? "No custom site rules yet."
            : "暂无网站专属规则，可在上方添加或在网页右键菜单直接设置。"
        }
        lang={lang}
        renderItem={([origin, rule]) => (
          <>
            <div class="list-row-main">
              <strong>{origin}</strong>
              <p class="hint">
                {[
                  rule.mode === "auto"
                    ? en
                      ? "Auto"
                      : "自动翻译"
                    : rule.mode === "never"
                      ? en
                        ? "Never"
                        : "不自动翻译"
                      : en
                        ? "Manual"
                        : "手动",
                  rule.display === "bilingual"
                    ? en
                      ? "Bilingual"
                      : "双语"
                    : rule.display === "chinese"
                      ? en
                        ? "Translated"
                        : "仅译文"
                      : "",
                  rule.routing ? formatRoutingLabel(rule.routing, lang) : "",
                  rule.articleOnly ? (en ? "Article only" : "仅正文") : "",
                  rule.skipSelector
                    ? en
                      ? `Skip: ${rule.skipSelector}`
                      : `跳过：${rule.skipSelector}`
                    : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
            <div class="actions" style={{ margin: 0 }}>
              <Button
                size="sm"
                onClick={() => {
                  setSiteOrigin(origin);
                  setSiteBehavior(rule.mode || "default");
                  setSiteDisplay(rule.display || "");
                  setSiteRouting(rule.routing || "");
                  setSiteSourceLang(rule.sourceLang || "");
                  setSiteArticleOnly(Boolean(rule.articleOnly));
                  setSiteSkipSelector(rule.skipSelector || "");
                }}
              >
                {en ? "Edit" : "编辑"}
              </Button>
              <Button
                size="sm"
                variant="danger"
                icon={<IconTrash size={13} />}
                busy={store.isBusy(`site:remove:${origin}`)}
                onClick={() => void handleRemoveSite(origin, rule)}
              >
                {en ? "Remove" : "移除"}
              </Button>
            </div>
          </>
        )}
      />
    </SettingGroup>
  );
}
