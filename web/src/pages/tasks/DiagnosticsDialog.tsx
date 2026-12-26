import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  Dialog,
  IconDownload,
  resolveError,
  toast,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../../api";
import { toUiLang, type ManagerLocale } from "../../i18n";
import { FaultBanner } from "../../ui/fault-banner";
import { Skeleton } from "../../ui/primitives";
import { summarizeDiagnosticsPack } from "./tasks-view";

export function DiagnosticsDialog({
  open,
  locale,
  onClose,
}: {
  open: boolean;
  locale: ManagerLocale;
  onClose: () => void;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const [diag, setDiag] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  const loadDiagnostics = async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setLoadError(null);
    setExportError(null);
    try {
      const res = await api<Record<string, unknown>>("/api/v1/diagnostics");
      if (reqId !== reqIdRef.current) return;
      setDiag(res && typeof res === "object" ? res : {});
    } catch (err) {
      if (reqId !== reqIdRef.current) return;
      setLoadError(resolveError(err, uiLang).message);
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!open) {
      reqIdRef.current += 1;
      setDiag(null);
      setLoadError(null);
      setExportError(null);
      setLoading(false);
      setExporting(false);
      return;
    }
    void loadDiagnostics();
  }, [open]);

  const summary = useMemo(
    () => (diag ? summarizeDiagnosticsPack(diag, uiLang) : null),
    [diag, uiLang],
  );

  const handleExport = async () => {
    if (!diag || exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      if (isDesktopMode) {
        await nativeCommand("export");
        toast(
          en
            ? "Diagnostics file saved (tokens & keys redacted)."
            : "已保存脱敏诊断文件（所有密钥与 Token 已自动剔除）。",
          "success",
        );
        onClose();
        return;
      }
      const blob = new Blob([JSON.stringify(diag, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `mistral-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      toast(
        en ? "Exported redacted diagnostics JSON." : "已导出脱敏诊断 JSON。",
        "success",
      );
      onClose();
    } catch (err) {
      const resolved = resolveError(err, uiLang);
      if (!resolved.isCancelled) {
        setExportError(resolved.message);
      }
    } finally {
      setExporting(false);
    }
  };

  return (
    <Dialog
      open={open}
      title={en ? "Export diagnostics pack" : "导出诊断包"}
      lang={uiLang}
      onClose={onClose}
    >
      {(requestCancel) => (
        <div class="tl-diag-body">
          {loadError ? (
            <FaultBanner
              reason={loadError}
              impact={en ? "Unable to preview diagnostics pack contents." : "无法预览诊断包内容。"}
              action={{
                label: en ? "Retry" : "重试",
                onClick: () => void loadDiagnostics(),
              }}
            />
          ) : null}

          {exportError ? (
            <FaultBanner
              reason={exportError}
              impact={en ? "Diagnostics pack export failed." : "诊断包导出失败。"}
            />
          ) : null}

          {loading ? (
            <Skeleton
              rows={5}
              height={28}
              label={en ? "Gathering diagnostics…" : "正在汇总诊断信息…"}
            />
          ) : summary ? (
            <>
              <div class="tl-diag-head">
                <span>{en ? "Contents (redacted)" : "包内容（已脱敏）"}</span>
                <span class="tl-muted tl-mono">
                  {en
                    ? `${summary.items.length} sections · ${summary.totalSizeLabel}`
                    : `${summary.items.length} 项 · 共 ${summary.totalSizeLabel}`}
                </span>
              </div>
              <div class="tl-diag-list" role="list">
                {summary.items.map((item) => (
                  <div key={item.key} class="tl-diag-item" role="listitem">
                    <span class="tl-diag-name">{item.label}</span>
                    <span class="tl-muted tl-mono">{item.sizeLabel}</span>
                  </div>
                ))}
              </div>
            </>
          ) : null}

          <p class="tl-diag-note">
            {en
              ? "Access tokens, API keys, and extension tokens are removed."
              : "访问 Token、API Key、扩展令牌已剔除"}
          </p>

          <div class="tl-diag-actions">
            <Button size="sm" variant="ghost" onClick={requestCancel}>
              {en ? "Cancel" : "取消"}
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon={<IconDownload size={14} />}
              disabled={!diag || loading}
              busy={exporting}
              onClick={() => void handleExport()}
            >
              {en ? "Export" : "导出"}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
