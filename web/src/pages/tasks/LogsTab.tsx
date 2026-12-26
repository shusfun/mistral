import { Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  IconChevronRight,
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
import {
  buildHighlightParts,
  buildReadableLogView,
  describeLogEmptyState,
  logLevelStatus,
  type ReadableLogLine,
} from "./log-lines";
import { MAX_LOG_LINES, type LogFilterMode } from "./tasks-view";

function isScrolledToBottom(el: HTMLDivElement | null): boolean {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
}

function HighlightText({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return <>{text}</>;
  const { parts } = buildHighlightParts(text, query.trim());
  return (
    <>
      {parts.map((part, idx) =>
        part.hit ? (
          <mark key={idx} class="tl-mark">
            {part.text}
          </mark>
        ) : (
          part.text
        ),
      )}
    </>
  );
}

function LogLineRow({
  line,
  query,
  uiLang,
}: {
  line: ReadableLogLine;
  query: string;
  uiLang: "zh-CN" | "en";
}) {
  const [open, setOpen] = useState(false);
  const en = uiLang === "en";
  const levelStatus = logLevelStatus(line.parsed.level, uiLang);
  const hasMsgHit = line.messageParts.some((p) => p.hit);
  const hasDetails = line.detailEntries.length > 0;
  const onlyDetailHit = query.trim().length > 0 && line.detailHit && !hasMsgHit;

  return (
    <div class="tl-log-line">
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
            alignItems: "center",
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
          {hasDetails ? (
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={open ? "true" : "false"}
              onClick={() => setOpen((v) => !v)}
              style={{
                flex: "none",
                minHeight: "22px",
                height: "22px",
                padding: "0 var(--space-2)",
                fontSize: "var(--font-xs)",
                color: "var(--color-muted)",
                whiteSpace: "nowrap",
              }}
            >
              <span
                style={{
                  display: "inline-flex",
                  transform: open ? "rotate(90deg)" : undefined,
                  transition: "transform var(--motion-fast) var(--ease-out)",
                }}
              >
                <IconChevronRight size={12} />
              </span>
              {open
                ? en
                  ? "Hide details"
                  : "收起详情"
                : onlyDetailHit
                  ? en
                    ? "Details (match)"
                    : "详情（命中）"
                  : en
                    ? "Details"
                    : "详情"}
            </Button>
          ) : null}
        </div>
        {hasDetails && open ? (
          <dl
            style={{
              display: "grid",
              gridTemplateColumns: "auto minmax(0, 1fr)",
              gap: "var(--space-1) var(--space-3)",
              margin: "0 0 var(--space-1)",
              padding: "var(--space-2) var(--space-3)",
              border: "1px solid var(--color-border)",
              borderRadius: "var(--radius-sm)",
              background: "var(--color-sunken)",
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
                  <HighlightText text={key} query={query} />
                </dt>
                <dd
                  style={{
                    margin: 0,
                    color: "var(--color-text)",
                    overflowWrap: "anywhere",
                    whiteSpace: "pre-wrap",
                  }}
                >
                  <HighlightText text={value} query={query} />
                </dd>
              </Fragment>
            ))}
          </dl>
        ) : null}
      </div>
    </div>
  );
}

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
  const [atBottom, setAtBottom] = useState(true);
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
  const emptyState = useMemo(
    () =>
      describeLogEmptyState({
        total: view.totalLines,
        matched: view.unfilteredMatchCount,
        levelFiltered: onlyErrorWarn,
        query: searchText,
        lang: uiLang,
      }),
    [view.totalLines, view.unfilteredMatchCount, onlyErrorWarn, searchText, uiLang],
  );

  useEffect(() => {
    setAtBottom(isScrolledToBottom(logBoxRef.current));
  }, [view.lines.length, active, rawLogs]);

  const jumpToLatest = () => {
    const el = logBoxRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setAtBottom(true);
  };

  const hiddenMatchCount = Math.max(0, view.unfilteredMatchCount - view.matchCount);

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
          {hasQuery ? (
            <SegmentedControl<LogFilterMode>
              value={mode}
              ariaLabel={en ? "Log filter mode" : "日志筛选模式"}
              onChange={setMode}
              options={[
                { value: "matched", label: en ? "Matched only" : "只看匹配行" },
                { value: "all", label: en ? "Show all" : "显示全部并高亮" },
              ]}
            />
          ) : null}
          <Button
            size="sm"
            variant="secondary"
            disabled={view.lines.length === 0 || atBottom}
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
          {emptyState.text}
        </div>
      ) : rawLogs !== null ? (
        <div class="tl-log-panel">
          <div class="tl-log-meta">
            <span>
              {hasQuery
                ? onlyErrorWarn && hiddenMatchCount > 0
                  ? en
                    ? `${view.matchCount} error/warning match(es) (${hiddenMatchCount} more hidden)`
                    : `${view.matchCount} 行错误或警告匹配（另有 ${hiddenMatchCount} 行匹配被隐藏）`
                  : en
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
            <div
              class="tl-log-empty"
              role="status"
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: "var(--space-2)",
              }}
            >
              <span>{emptyState.text}</span>
              {emptyState.showAllAction ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setOnlyErrorWarn(false)}
                >
                  {en ? "Show all logs" : "显示全部日志"}
                </Button>
              ) : null}
            </div>
          ) : (
            <div
              ref={logBoxRef}
              class="tl-log"
              role="region"
              aria-label={en ? "Manager logs" : "运行日志"}
              onScroll={(e) => setAtBottom(isScrolledToBottom(e.currentTarget))}
            >
              {view.lines.map((line) => (
                <LogLineRow
                  key={line.lineNo}
                  line={line}
                  query={searchText}
                  uiLang={uiLang}
                />
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
