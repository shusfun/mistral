import { useEffect, useState } from "preact/hooks";
import {
  ConfirmHost,
  IconActivity,
  IconBookOpen,
  IconServer,
  StateBlock,
  ToastViewport,
  normalizeUiLang,
  resolveError,
  type UiLang,
} from "@shared/design-system";
import { DiagnosticSection } from "./DiagnosticSection";
import { ManagerSection } from "./ManagerSection";
import { ReadingSection } from "./ReadingSection";
import { DEFAULT_UI_LANG } from "../inpage/errors-lite";
import { applyThemeDom, runTracedUiOp, scopedRpc } from "./rpc";
import { SkeletonLines } from "../ui/status";
import pkg from "../../package.json";
import type { SectionId, SettingsView } from "./types";

const SECTIONS: {
  id: SectionId;
  zhTitle: string;
  enTitle: string;
  zhSummary: string;
  enSummary: string;
}[] = [
  {
    id: "manager",
    zhTitle: "管理器连接",
    enTitle: "Manager",
    zhSummary: "配对本机 mistral 服务（独立运行或由 Berth 托管），前往配置翻译服务与词库。",
    enSummary: "Pair with the local mistral service (standalone or hosted by Berth) and open service settings.",
  },
  {
    id: "reading",
    zhTitle: "阅读与网站",
    enTitle: "Reading & Sites",
    zhSummary: "目标语言、双语排版、站点规则与 PDF 阅读。",
    enSummary:
      "Target language, bilingual layout, site rules and the PDF reader.",
  },
  {
    id: "diagnostic",
    zhTitle: "诊断与清理",
    enTitle: "Diagnostics",
    zhSummary: "查看脱敏的链路记录，清理旧版留下的浏览器缓存。",
    enSummary:
      "Inspect redacted traces and clean cache left by older versions.",
  },
];

function parseHashRoute(): SectionId {
  const rawId = location.hash.replace(/^#/, "").split("?", 2)[0];
  if (rawId === "reading-file-access") return "reading";
  if (
    rawId === "service" ||
    rawId === "packs" ||
    rawId === "storage" ||
    rawId === "update"
  ) {
    return "manager";
  }
  return SECTIONS.some((s) => s.id === rawId)
    ? (rawId as SectionId)
    : "manager";
}

export function App() {
  const [section, setSection] = useState<SectionId>(() => parseHashRoute());
  const [config, setConfig] = useState<SettingsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{
    message: string;
    detail?: string;
  } | null>(null);

  const lang: UiLang = normalizeUiLang(config?.["ui.locale"] || DEFAULT_UI_LANG);
  const en = lang === "en";

  const version =
    typeof chrome !== "undefined" && chrome.runtime?.getManifest
      ? chrome.runtime.getManifest().version
      : pkg.version;

  const syncConfig = (c: SettingsView) => {
    setConfig(c);
    applyThemeDom(c["ui.theme"] || "system");
    document.documentElement.lang = c["ui.locale"] === "en" ? "en" : DEFAULT_UI_LANG;
  };

  const loadInitial = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      await runTracedUiOp("settings-load", async (t) => {
        const priv = await scopedRpc(t).send<SettingsView>("PRIVATE");
        syncConfig(priv);
      });
    } catch (err) {
      const resolved = resolveError(err, lang);
      setLoadError({ message: resolved.message, detail: resolved.raw });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadInitial();
    const onHash = () => setSection(parseHashRoute());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const selectSection = (id: SectionId) => {
    location.hash = id;
    setSection(id);
  };

  const navIcon = (id: SectionId) => {
    if (id === "manager") return <IconServer size={16} />;
    if (id === "reading") return <IconBookOpen size={16} />;
    return <IconActivity size={16} />;
  };

  const activeMeta = SECTIONS.find((s) => s.id === section) || SECTIONS[0];

  return (
    <div class="qy-shell">
      <aside class="qy-side">
        <div class="qy-brand">
          <img src="./icons/logo.svg" alt="" />
          <div>
            <div class="qy-brand-name">{en ? "Qingyi" : "轻译"}</div>
            <div class="qy-brand-meta">v{version}</div>
          </div>
        </div>

        <nav class="qy-nav" aria-label={en ? "Settings sections" : "设置分区"}>
          {SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              class="qy-nav-item"
              onClick={() => selectSection(item.id)}
              aria-current={item.id === section ? "page" : undefined}
            >
              {navIcon(item.id)}
              <span>{en ? item.enTitle : item.zhTitle}</span>
            </button>
          ))}
        </nav>

        <div class="qy-side-foot">
          {en
            ? "Translation runs in mistral on this computer."
            : "翻译由本机 mistral 完成"}
        </div>
      </aside>

      <main class="qy-main">
        <div class="qy-main-inner">
          <header class="qy-page-head">
            <h1 class="qy-page-title">
              {en ? activeMeta.enTitle : activeMeta.zhTitle}
            </h1>
            <p class="qy-page-desc">
              {en ? activeMeta.enSummary : activeMeta.zhSummary}
            </p>
          </header>

          {loading ? (
            <SkeletonLines widths={[100, 100, 64]} />
          ) : loadError || !config ? (
            <StateBlock
              kind="failed"
              message={
                loadError?.message ||
                (en ? "Failed to load settings" : "读取设置失败")
              }
              detail={loadError?.detail}
              onRetry={() => void loadInitial()}
              lang={lang}
            />
          ) : section === "manager" ? (
            <ManagerSection
              config={config}
              onSavedConfig={syncConfig}
              lang={lang}
            />
          ) : section === "reading" ? (
            <ReadingSection
              config={config}
              onSavedConfig={syncConfig}
              lang={lang}
            />
          ) : (
            <DiagnosticSection lang={lang} />
          )}
        </div>
      </main>

      <ConfirmHost />
      <ToastViewport />
    </div>
  );
}
