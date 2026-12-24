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
import { applyThemeDom, runTracedUiOp, scopedRpc } from "./rpc";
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
    zhSummary: "配对 Berth 托管的 mistral 服务，前往配置翻译服务与词库。",
    enSummary: "Pair with Berth-managed mistral service and open service settings.",
  },
  {
    id: "reading",
    zhTitle: "阅读与网站",
    enTitle: "Reading & Sites",
    zhSummary: "定制目标语言、双语排版、站点规则与 PDF 阅读。",
    enSummary: "Customize target language, bilingual layout, site rules, and PDF reader.",
  },
  {
    id: "diagnostic",
    zhTitle: "诊断与清理",
    enTitle: "Diagnostics",
    zhSummary: "查看脱敏链路记录，或清理旧版浏览器残留缓存。",
    enSummary: "Inspect redacted W3C traces or clean legacy browser cache.",
  },
];

function parseHashRoute(): SectionId {
  const rawId = location.hash.replace(/^#/, "").split("?", 2)[0];
  if (rawId === "reading-file-access") return "reading";
  if (rawId === "service" || rawId === "packs" || rawId === "storage" || rawId === "update") {
    return "manager";
  }
  return SECTIONS.some((s) => s.id === rawId) ? (rawId as SectionId) : "manager";
}

export function App() {
  const [section, setSection] = useState<SectionId>(() => parseHashRoute());
  const [config, setConfig] = useState<SettingsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{
    message: string;
    detail?: string;
  } | null>(null);

  const lang: UiLang = normalizeUiLang(config?.["ui.locale"] || "zh-CN");
  const en = lang === "en";

  const version =
    typeof chrome !== "undefined" && chrome.runtime?.getManifest
      ? chrome.runtime.getManifest().version
      : "0.2.0";

  const syncConfig = (c: SettingsView) => {
    setConfig(c);
    applyThemeDom(c["ui.theme"] || "system");
    document.documentElement.lang = c["ui.locale"] === "en" ? "en" : "zh-CN";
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
    if (id === "manager") return <IconServer size={15} />;
    if (id === "reading") return <IconBookOpen size={15} />;
    return <IconActivity size={15} />;
  };

  if (loading) {
    return (
      <main class="ds-shell" style={{ maxWidth: "961px", margin: "0 auto", padding: "var(--space-5)" }}>
        <StateBlock
          kind="loading"
          message={en ? "Loading Qingyi Settings…" : "正在读取轻译设置…"}
        />
      </main>
    );
  }

  if (loadError || !config) {
    return (
      <main class="ds-shell" style={{ maxWidth: "961px", margin: "0 auto", padding: "var(--space-5)" }}>
        <StateBlock
          kind="failed"
          message={loadError?.message || (en ? "Failed to load settings" : "读取设置失败")}
          detail={loadError?.detail}
        />
      </main>
    );
  }

  const activeMeta = SECTIONS.find((s) => s.id === section) || SECTIONS[0];

  return (
    <div class="ds-app-layout" style={{ minHeight: "100vh", display: "grid", gridTemplateColumns: "235px minmax(0, 1fr)" }}>
      <aside
        style={{
          borderInlineEnd: "1px solid var(--color-border)",
          background: "var(--color-surface)",
          padding: "var(--space-4)",
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-3)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", padding: "var(--space-1)" }}>
          <img src="./icons/logo.svg" alt="" width={23} height={23} />
          <div>
            <strong style={{ fontSize: "var(--font-md)" }}>
              {en ? "Qingyi" : "轻译"}
            </strong>
            <div style={{ fontSize: "var(--font-xs)", color: "var(--color-muted)" }}>
              v{version} · mistral
            </div>
          </div>
        </div>

        <nav style={{ display: "flex", flexDirection: "column", gap: "var(--space-1)" }}>
          {SECTIONS.map((item) => {
            const active = item.id === section;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => selectSection(item.id)}
                aria-current={active ? "page" : undefined}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "var(--space-2)",
                  padding: "9px 11px",
                  borderRadius: "var(--radius-sm)",
                  border: active
                    ? "1px solid var(--color-border-strong, var(--color-border))"
                    : "1px solid transparent",
                  background: active ? "var(--color-raised)" : "transparent",
                  color: "var(--color-text)",
                  fontWeight: active ? 600 : 400,
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                {navIcon(item.id)}
                <span>{en ? item.enTitle : item.zhTitle}</span>
              </button>
            );
          })}
        </nav>
      </aside>

      <main style={{ padding: "var(--space-5)", maxWidth: "881px" }}>
        <header style={{ marginBottom: "var(--space-4)" }}>
          <h1 style={{ margin: 0, fontSize: "var(--font-xl)" }}>
            {en ? activeMeta.enTitle : activeMeta.zhTitle}
          </h1>
          <div style={{ marginTop: "5px", color: "var(--color-muted)", fontSize: "var(--font-sm)" }}>
            {en ? activeMeta.enSummary : activeMeta.zhSummary}
          </div>
        </header>

        {section === "manager" ? (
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
      </main>

      <ConfirmHost />
      <ToastViewport />
    </div>
  );
}
