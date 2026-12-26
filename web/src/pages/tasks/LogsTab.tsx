import { Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  Disclosure,
  IconRefresh,
  SearchInput,
  SegmentedControl,
  Switch,
  formatBytes,
  resolveError,
} from "@shared/design-system";
import { api } from "../../api";
import { toUiLang, type ManagerLocale } from "../../i18n";
import { FaultBanner } from "../../ui/fault-banner";
import { Skeleton } from "../../ui/primitives";
import { StatusText } from "../../ui/status-text";
import { buildReadableLogView, logLevelStatus } from "./log-lines";
import { MAX_LOG_LINES, type LogFilterMode } from "./tasks-view";

export function LogsTab({
  locale,
  active,
  presetFilter = "",
}: {
  locale: ManagerLocale;
  active: boolean;
  presetFilter?: string;
}) {
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";
  const [rawLogs, setRawLogs] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchText, setSearchText] = useState(presetFilter);
  const [mode, setMode] = useState<LogFilterMode>("matched");
  const [onlyErrorWarn, setOnlyErrorWarn] = useState(false);
  const reqIdRef = useRef(0);
  const loadedOnceRef = useRef(false);
  const logBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (presetFilter) {
      setSearchText(presetFilter);
    }
  }, [presetFilter]);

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

  const jumpToLatest = () => {
    const el = logBoxRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  };

  const view = useMemo(
    () =>
      buildReadableLogView(rawLogs ?? "", {
        query: searchText,
        mode,
        onlyErrorWarn,
        lang: uiLang,
        maxLines: MAX_LOG_LINES,
      }),
    [rawLogs, searchText, mode, onlyErrorWarn, uiLang],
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
          <Switch
            checked={onlyErrorWarn}
            onChange={setOnlyErrorWarn}
            label={en ? "Errors & warnings only" : "只看错误和警告"}
          />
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
            disabled={view.lines.length === 0}
            onClick={jumpToLatest}
          >
            {en ? "Jump to latest" : "跳到最新"}
          </Button>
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
                : onlyErrorWarn
                  ? en
                    ? `Showing ${view.lines.length} error/warning line(s) of ${view.totalLines}`
                    : `共 ${view.totalLines} 行，显示 ${view.lines.length} 行错误和警告`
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
              {onlyErrorWarn && !hasQuery
                ? en
                  ? "No error or warning log lines."
                  : "暂无错误或警告日志"
                : en
                  ? "No lines match the current filter."
                  : "没有匹配的日志行"}
            </div>
          ) : (
            <div
              ref={logBoxRef}
              class="tl-log"
              role="region"
              aria-label={en ? "Manager logs" : "运行日志"}
            >
              {view.lines.map((line) => {
                const levelStatus = logLevelStatus(line.parsed.level, uiLang);
                return (
                  <div key={line.lineNo} class="tl-log-line">
                    <span class="tl-log-no" aria-hidden="true">
                      {line.lineNo}
                    </span>
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "var(--space-1)",
                        minWidth: 0,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "baseline",
                          gap: "var(--space-2)",
                          flexWrap: "wrap",
                          minWidth: 0,
                        }}
                      >
                        <span
                          title={line.rawTime}
                          style={{
                            flex: "none",
                            whiteSpace: "nowrap",
                            color: "var(--color-muted)",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {line.parsed.time}
                        </span>
                        <span style={{ flex: "none", whiteSpace: "nowrap" }}>
                          <StatusText
                            state={levelStatus.state}
                            label={levelStatus.label}
                            lang={uiLang}
                          />
                        </span>
                        <span
                          style={{
                            flex: "1 1 200px",
                            minWidth: 0,
                            whiteSpace: "pre-wrap",
                            overflowWrap: "break-word",
                            wordBreak: "normal",
                            color: "var(--color-text)",
                          }}
                        >
                          {line.parsed.message === ""
                            ? "—"
                            : line.messageParts.map((part, idx) =>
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
                      {line.detailEntries.length > 0 ? (
                        <div style={{ maxWidth: "100%", minWidth: 0 }}>
                          <Disclosure summary={en ? "Details" : "详情"}>
                            <dl
                              style={{
                                display: "grid",
                                gridTemplateColumns: "auto minmax(0, 1fr)",
                                gap: "var(--space-1) var(--space-3)",
                                margin: 0,
                                fontSize: "var(--font-xs)",
                              }}
                            >
                              {line.detailEntries.map(([key, value]) => (
                                <Fragment key={key}>
                                  <dt
                                    style={{
                                      color: "var(--color-muted)",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {key}
                                  </dt>
                                  <dd
                                    style={{
                                      margin: 0,
                                      color: "var(--color-text)",
                                      overflowWrap: "anywhere",
                                      whiteSpace: "pre-wrap",
                                    }}
                                  >
                                    {value}
                                  </dd>
                                </Fragment>
                              ))}
                            </dl>
                          </Disclosure>
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
