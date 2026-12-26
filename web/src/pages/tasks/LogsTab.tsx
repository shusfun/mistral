import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  IconRefresh,
  SearchInput,
  SegmentedControl,
  formatBytes,
  resolveError,
} from "@shared/design-system";
import { api } from "../../api";
import { toUiLang, type ManagerLocale } from "../../i18n";
import { FaultBanner } from "../../ui/fault-banner";
import { Skeleton } from "../../ui/primitives";
import { buildLogView, MAX_LOG_LINES, type LogFilterMode } from "./tasks-view";

export function LogsTab({
  locale,
  active,
}: {
  locale: ManagerLocale;
  active: boolean;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const [rawLogs, setRawLogs] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchText, setSearchText] = useState("");
  const [mode, setMode] = useState<LogFilterMode>("matched");
  const reqIdRef = useRef(0);
  const loadedOnceRef = useRef(false);

  const loadLogs = async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await api<{ logs: string }>("/api/v1/logs");
      if (reqId !== reqIdRef.current) return;
      loadedOnceRef.current = true;
      setRawLogs(typeof res.logs === "string" ? res.logs : "");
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
    if (active && !loadedOnceRef.current && !loading) {
      void loadLogs();
    }
  }, [active]);

  const view = useMemo(
    () => buildLogView(rawLogs ?? "", searchText, mode, MAX_LOG_LINES),
    [rawLogs, searchText, mode],
  );
  const hasQuery = searchText.trim().length > 0;

  return (
    <div class="tl-logs-root">
      <div class="tl-logs-toolbar">
        <div class="tl-logs-search">
          <SearchInput
            value={searchText}
            placeholder={en ? "Search logs…" : "搜索日志内容…"}
            en={en}
            onValueInput={setSearchText}
          />
        </div>
        <div class="tl-logs-controls">
          <SegmentedControl<LogFilterMode>
            value={mode}
            ariaLabel={en ? "Log filter mode" : "日志筛选模式"}
            onChange={setMode}
            options={[
              { value: "matched", label: en ? "Matched only" : "只看匹配行" },
              { value: "all", label: en ? "Show all" : "显示全部并高亮" },
            ]}
          />
          <Button
            size="sm"
            variant="secondary"
            icon={<IconRefresh size={13} />}
            busy={loading}
            onClick={() => void loadLogs()}
          >
            {en ? "Refresh" : "刷新"}
          </Button>
        </div>
      </div>

      {loadError ? (
        <FaultBanner
          reason={loadError}
          impact={en ? "Unable to load recent manager logs." : "无法读取最近运行日志。"}
          action={{
            label: en ? "Retry" : "重试",
            onClick: () => void loadLogs(),
          }}
        />
      ) : null}

      {rawLogs === null && loading ? (
        <Skeleton
          rows={6}
          height={24}
          label={en ? "Loading logs…" : "正在加载日志…"}
        />
      ) : rawLogs !== null && view.totalLines === 0 ? (
        <div class="tl-log-empty" role="status">
          {en ? "No log entries recorded yet." : "暂无日志记录"}
        </div>
      ) : rawLogs !== null ? (
        <div class="tl-log-panel">
          <div class="tl-log-meta">
            <span>
              {hasQuery
                ? en
                  ? `${view.matchCount} matching line(s)`
                  : `${view.matchCount} 行匹配`
                : en
                  ? `Showing ${view.lines.length} of ${view.totalLines} lines (recent ${formatBytes(64 * 1024, uiLang)} of logs, redacted)`
                  : `共 ${view.totalLines} 行（最近 ${formatBytes(64 * 1024, uiLang)} 日志，已脱敏）`}
            </span>
            {view.truncated ? (
              <span class="tl-log-trunc">
                {en
                  ? `More than ${MAX_LOG_LINES} lines; showing the last ${MAX_LOG_LINES}.`
                  : `超过 ${MAX_LOG_LINES} 行，仅渲染末尾 ${MAX_LOG_LINES} 行`}
              </span>
            ) : null}
          </div>

          {view.lines.length === 0 ? (
            <div class="tl-log-empty" role="status">
              {en ? "No lines match the current filter." : "没有匹配的日志行"}
            </div>
          ) : (
            <div class="tl-log" role="region" aria-label={en ? "Manager logs" : "运行日志"}>
              {view.lines.map((line) => (
                <div key={line.lineNo} class="tl-log-line">
                  <span class="tl-log-no" aria-hidden="true">
                    {line.lineNo}
                  </span>
                  <span class="tl-log-text">
                    {line.parts.map((part, idx) =>
                      part.hit ? (
                        <mark key={idx} class="tl-mark">
                          {part.text}
                        </mark>
                      ) : (
                        part.text
                      ),
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
