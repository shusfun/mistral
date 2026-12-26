import { useState } from "preact/hooks";
import { Button, applyTheme } from "@shared/design-system";
import { OperationProgress } from "../components/OperationProgress";
import type { OperationItem } from "../types";

const NOW = "2026-12-24T02:20:00.000Z";

const SAMPLES: { title: string; kindLabel: string; op: OperationItem; compact?: boolean; hasActions?: boolean }[] = [
  {
    title: "进行中（有总大小）",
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
    title: "进行中（未知总大小，不确定进度条）",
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
    title: "进行中（导入按文件数）",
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
    title: "进行中（未知 step 不露英文）",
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
    title: "待重启生效（pending_restart）",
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
    title: "失败（failed + 可重试 + 原始原因折叠）",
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
    title: "已中断（interrupted + 可重试）",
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
  {
    title: "已取消（cancelled）",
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
    title: "紧凑模式（compact）",
    kindLabel: "切换至 CPU",
    compact: true,
    hasActions: true,
    op: {
      id: "op-10",
      kind: "fallback_cpu",
      state: "running",
      step: "preparing_engine",
      progress: 64 * 1024 * 1024,
      total: 128 * 1024 * 1024,
      trace_id: "t-10",
      updated_at: NOW,
    },
  },
];

export function OperationPreviewPage() {
  const initialTheme =
    new URLSearchParams(window.location.search).get("theme") === "dark"
      ? "dark"
      : "light";
  const [theme, setTheme] = useState<"light" | "dark">(initialTheme);
  applyTheme(theme);

  const toggleTheme = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    applyTheme(next);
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
            仅开发模式可见（?view=op-preview）
          </p>
        </div>
        <Button size="sm" onClick={toggleTheme}>
          切换到{theme === "light" ? "深色" : "浅色"}
        </Button>
      </header>
      <div style={{ display: "grid", gap: "16px" }}>
        {SAMPLES.map((s) => (
          <section
            key={s.op.id}
            style={{
              display: "grid",
              gap: "8px",
              padding: "12px 14px",
              border: "1px solid var(--color-border)",
              borderRadius: "var(--radius-md)",
              background: "var(--color-surface)",
            }}
          >
            <div style={{ fontSize: "12px", color: "var(--color-muted)" }}>
              {s.title}
            </div>
            <OperationProgress
              op={s.op}
              kindLabel={s.kindLabel}
              compact={s.compact}
              lang="zh-CN"
              onCancel={s.hasActions && s.op.state === "running" ? () => {} : undefined}
              onRetry={
                s.hasActions &&
                (s.op.state === "failed" ||
                  s.op.state === "interrupted" ||
                  s.op.state === "cancelled")
                  ? () => {}
                  : undefined
              }
              onRestart={s.hasActions && s.op.state === "pending_restart" ? () => {} : undefined}
            />
          </section>
        ))}
      </div>
    </main>
  );
}
