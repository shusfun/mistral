import { useEffect, useState } from "preact/hooks";
import { Button, applyTheme } from "@shared/design-system";
import { OperationProgress } from "../components/OperationProgress";
import {
  resolvePreviewTheme,
  themeToggleLabel,
  type PreviewTheme,
} from "../components/operation-progress/preview-theme";
import type { OperationItem } from "../types";

export { themeToggleLabel };

const NOW = "2026-12-24T02:20:00.000Z";

interface PreviewSample {
  title: string;
  kindLabel: string;
  op: OperationItem;
  hasActions?: boolean;
}

const FULL_SAMPLES: PreviewSample[] = [
  {
    title: "排队中（running + step=queued，静态灰条）",
    kindLabel: "部署准备与启动",
    hasActions: true,
    op: {
      id: "op-queued",
      kind: "prepare",
      state: "running",
      step: "queued",
      progress: 0,
      total: 0,
      trace_id: "t-queued",
      updated_at: NOW,
    },
  },
  {
    title: "进行中（确定进度，按字节）",
    kindLabel: "更新 mistral",
    hasActions: true,
    op: {
      id: "op-1",
      kind: "update",
      state: "running",
      step: "downloading",
      progress: 42 * 1024 * 1024,
      total: 100 * 1024 * 1024,
      detail: "v0.2.4",
      trace_id: "t-1",
      updated_at: NOW,
    },
  },
  {
    title: "进行中（不确定进度，未知总大小）",
    kindLabel: "安装 OCR 引擎",
    hasActions: true,
    op: {
      id: "op-2",
      kind: "ocr_install",
      state: "running",
      step: "extracting",
      progress: 18 * 1024 * 1024,
      total: 0,
      source: "translate",
      trace_id: "t-2",
      updated_at: NOW,
    },
  },
  {
    title: "进行中（确定进度，按文件数）",
    kindLabel: "本地模型导入",
    hasActions: true,
    op: {
      id: "op-3",
      kind: "import",
      state: "running",
      step: "importing",
      progress: 2,
      total: 5,
      asset_id: "hy-mt-demo",
      trace_id: "t-3",
      updated_at: NOW,
    },
  },
  {
    title: "进行中（未知 step 不露英文，不确定进度）",
    kindLabel: "部署准备与启动",
    hasActions: true,
    op: {
      id: "op-4",
      kind: "prepare",
      state: "running",
      step: "some_future_backend_step",
      progress: 0,
      total: 0,
      trace_id: "t-4",
      updated_at: NOW,
    },
  },
  {
    title: "待重启生效（pending_restart，蓝色 info 语义）",
    kindLabel: "更新 mistral",
    hasActions: true,
    op: {
      id: "op-5",
      kind: "update",
      state: "pending_restart",
      step: "ready_to_restart",
      progress: 100 * 1024 * 1024,
      total: 100 * 1024 * 1024,
      detail: "v0.2.4",
      trace_id: "t-5",
      updated_at: NOW,
    },
  },
  {
    title: "已完成（success）",
    kindLabel: "安装 OCR 引擎",
    op: {
      id: "op-6",
      kind: "ocr_install",
      state: "success",
      step: "ready",
      progress: 50 * 1024 * 1024,
      total: 50 * 1024 * 1024,
      detail: "RapidOCR PP-OCRv4 已就绪",
      trace_id: "t-6",
      updated_at: NOW,
    },
  },
  {
    title: "失败（failed + 原始原因折叠 + 重试）",
    kindLabel: "更新 mistral",
    hasActions: true,
    op: {
      id: "op-7",
      kind: "update",
      state: "failed",
      step: "downloading",
      progress: 12 * 1024 * 1024,
      total: 100 * 1024 * 1024,
      error: "download_connection_failed: connection reset by peer",
      trace_id: "t-7",
      updated_at: NOW,
    },
  },
  {
    title: "已取消（cancelled，圆点+文字 + 重试）",
    kindLabel: "部署准备与启动",
    hasActions: true,
    op: {
      id: "op-9",
      kind: "prepare",
      state: "cancelled",
      step: "preparing_model",
      progress: 0,
      total: 0,
      trace_id: "t-9",
      updated_at: NOW,
    },
  },
  {
    title: "已中断（interrupted，琥珀语义 + 重试）",
    kindLabel: "下载与安装",
    hasActions: true,
    op: {
      id: "op-8",
      kind: "install",
      state: "interrupted",
      step: "downloading",
      progress: 300 * 1024 * 1024,
      total: 900 * 1024 * 1024,
      error: "operation_failed",
      trace_id: "t-8",
      updated_at: NOW,
    },
  },
];

const COMPACT_SAMPLES: PreviewSample[] = [
  {
    title: "紧凑 · 排队中",
    kindLabel: "部署准备与启动",
    hasActions: true,
    op: {
      id: "op-c-queued",
      kind: "prepare",
      state: "running",
      step: "queued",
      progress: 0,
      total: 0,
      trace_id: "t-c-queued",
      updated_at: NOW,
    },
  },
  {
    title: "紧凑 · 进行中（确定进度）",
    kindLabel: "切换至 CPU",
    hasActions: true,
    op: {
      id: "op-c-run",
      kind: "fallback_cpu",
      state: "running",
      step: "preparing_engine",
      progress: 64 * 1024 * 1024,
      total: 128 * 1024 * 1024,
      trace_id: "t-c-run",
      updated_at: NOW,
    },
  },
  {
    title: "紧凑 · 进行中（不确定进度）",
    kindLabel: "安装 OCR 引擎",
    hasActions: true,
    op: {
      id: "op-c-indet",
      kind: "ocr_install",
      state: "running",
      step: "verifying",
      progress: 0,
      total: 0,
      trace_id: "t-c-indet",
      updated_at: NOW,
    },
  },
  {
    title: "紧凑 · 待重启生效",
    kindLabel: "更新 mistral",
    hasActions: true,
    op: {
      id: "op-c-pending",
      kind: "update",
      state: "pending_restart",
      step: "ready_to_restart",
      progress: 100 * 1024 * 1024,
      total: 100 * 1024 * 1024,
      detail: "v0.2.4",
      trace_id: "t-c-pending",
      updated_at: NOW,
    },
  },
  {
    title: "紧凑 · 已完成",
    kindLabel: "术语整理",
    op: {
      id: "op-c-ok",
      kind: "glossary_curate",
      state: "success",
      step: "ready",
      progress: 2,
      total: 2,
      detail: "已整理 2 批术语",
      trace_id: "t-c-ok",
      updated_at: NOW,
    },
  },
  {
    title: "紧凑 · 失败",
    kindLabel: "部署准备与启动",
    hasActions: true,
    op: {
      id: "op-c-fail",
      kind: "prepare",
      state: "failed",
      step: "downloading",
      progress: 10 * 1024 * 1024,
      total: 80 * 1024 * 1024,
      error: "download_connection_failed: timeout",
      trace_id: "t-c-fail",
      updated_at: NOW,
    },
  },
  {
    title: "紧凑 · 已取消",
    kindLabel: "下载与安装",
    hasActions: true,
    op: {
      id: "op-c-cancel",
      kind: "install",
      state: "cancelled",
      step: "downloading",
      progress: 0,
      total: 0,
      trace_id: "t-c-cancel",
      updated_at: NOW,
    },
  },
  {
    title: "紧凑 · 已中断",
    kindLabel: "下载与安装",
    hasActions: true,
    op: {
      id: "op-c-interrupt",
      kind: "install",
      state: "interrupted",
      step: "downloading",
      progress: 30 * 1024 * 1024,
      total: 90 * 1024 * 1024,
      error: "operation_failed",
      trace_id: "t-c-interrupt",
      updated_at: NOW,
    },
  },
];

function PreviewCard({
  sample,
  compact = false,
}: {
  sample: PreviewSample;
  compact?: boolean;
}) {
  const { op } = sample;
  return (
    <section
      style={{
        display: "grid",
        gap: "8px",
        padding: "12px 14px",
        border: "1px solid var(--color-border)",
        borderRadius: "var(--radius-md)",
        background: "var(--color-panel)",
      }}
    >
      <div style={{ fontSize: "12px", color: "var(--color-muted)" }}>
        {sample.title}
      </div>
      <OperationProgress
        op={op}
        kindLabel={sample.kindLabel}
        compact={compact}
        lang="zh-CN"
        onCancel={sample.hasActions && op.state === "running" ? () => {} : undefined}
        onRetry={
          sample.hasActions &&
          (op.state === "failed" ||
            op.state === "interrupted" ||
            op.state === "cancelled")
            ? () => {}
            : undefined
        }
        onRestart={sample.hasActions && op.state === "pending_restart" ? () => {} : undefined}
      />
    </section>
  );
}

export function OperationPreviewPage() {
  const [theme, setTheme] = useState<PreviewTheme>(() =>
    resolvePreviewTheme({
      search: window.location.search,
      datasetTheme: document.documentElement.dataset.theme,
      prefersDark:
        typeof window.matchMedia === "function"
          ? window.matchMedia("(prefers-color-scheme: dark)").matches
          : false,
    }),
  );

  useEffect(() => {
    const queryTheme = new URLSearchParams(window.location.search).get("theme");
    if (queryTheme === "dark" || queryTheme === "light") {
      applyTheme(queryTheme);
    }

    const syncFromHost = () => {
      const dsTheme = document.documentElement.dataset.theme;
      if (dsTheme === "dark" || dsTheme === "light") {
        setTheme(dsTheme);
      } else if (typeof window.matchMedia === "function") {
        setTheme(
          window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light",
        );
      }
    };

    const observer = new MutationObserver(syncFromHost);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    const mql =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    mql?.addEventListener?.("change", syncFromHost);

    return () => {
      observer.disconnect();
      mql?.removeEventListener?.("change", syncFromHost);
    };
  }, []);

  const toggleTheme = () => {
    setTheme((prev) => {
      const next: PreviewTheme = prev === "light" ? "dark" : "light";
      applyTheme(next);
      return next;
    });
  };

  return (
    <main style={{ maxWidth: "760px", margin: "24px auto", padding: "0 20px 48px" }}>
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: "20px",
        }}
      >
        <div>
          <h1 style={{ margin: 0, fontSize: "20px" }}>OperationProgress 状态预览</h1>
          <p class="hint" style={{ margin: "4px 0 0" }}>
            仅开发模式可见，地址参数 <code>{"?view=op-preview"}</code>
          </p>
        </div>
        <Button size="sm" variant="secondary" onClick={toggleTheme}>
          {themeToggleLabel(theme)}
        </Button>
      </header>
      <div style={{ display: "grid", gap: "16px" }}>
        {FULL_SAMPLES.map((s) => (
          <PreviewCard key={s.op.id} sample={s} />
        ))}
      </div>
      <h2 style={{ margin: "28px 0 12px", fontSize: "16px" }}>紧凑模式（compact）</h2>
      <div style={{ display: "grid", gap: "12px" }}>
        {COMPACT_SAMPLES.map((s) => (
          <PreviewCard key={s.op.id} sample={s} compact />
        ))}
      </div>
    </main>
  );
}
