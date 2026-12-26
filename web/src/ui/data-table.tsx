import { Fragment, type ComponentChildren, type JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Button, Checkbox, SearchInput } from "@shared/design-system";
import { normalizeUiLang } from "@shared/design-system/errors";
import {
  applyTableQuery,
  pruneSelection,
  resolveRowTone,
  shouldShowControls,
  toggleAllOnPage,
  toggleSelection,
  type DataTableRowTone,
  type TableFilter,
} from "./data-table-model";
import { Menu, type MenuItem } from "./overlays";

const DEFAULT_NARROW_AT = 720;
const DEFAULT_CONTROLS_THRESHOLD = 5;

export interface Column<T> {
  key: string;
  header: ComponentChildren;
  align?: "start" | "end" | "center";
  width?: string;
  render: (row: T) => ComponentChildren;
  priority?: "primary" | "secondary";
  actions?: boolean;
}

export interface BulkAction {
  key: string;
  label: string;
  danger?: boolean;
  onRun: (keys: string[]) => void;
}

function detectEnglish(): boolean {
  const docLang = typeof document !== "undefined" ? document.documentElement.lang : null;
  return normalizeUiLang(docLang) === "en";
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  label,
  isExpanded,
  renderExpanded,
  onRowClick,
  rowClassName,
  rowTone,
  maxHeight,
  fixedLayout = false,
  wrapClassName,
  search,
  filters,
  pageSize,
  selectable = false,
  selected,
  onSelectedChange,
  bulkActions,
  rowMenu,
  narrowAt,
  controlsThreshold,
  empty,
}: {
  columns: Column<T>[];
  rows: readonly T[];
  rowKey: (row: T, index: number) => string;
  label: string;
  isExpanded?: (row: T) => boolean;
  renderExpanded?: (row: T) => ComponentChildren;
  onRowClick?: (row: T) => void;
  rowClassName?: (row: T) => string | undefined;
  rowTone?: (row: T) => DataTableRowTone | undefined;
  maxHeight?: string;
  fixedLayout?: boolean;
  wrapClassName?: string;
  search?: { placeholder?: string; match: (row: T, needle: string) => boolean };
  filters?: readonly TableFilter<T>[];
  pageSize?: number;
  selectable?: boolean;
  selected?: ReadonlySet<string>;
  onSelectedChange?: (keys: Set<string>) => void;
  bulkActions?: readonly BulkAction[];
  rowMenu?: (row: T) => MenuItem[];
  narrowAt?: number;
  controlsThreshold?: number;
  empty?: ComponentChildren;
}): JSX.Element {
  const en = detectEnglish();
  const [searchText, setSearchText] = useState("");
  const [filterKey, setFilterKey] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [internalSelected, setInternalSelected] = useState<Set<string>>(() => new Set());
  const wrapRef = useRef<HTMLDivElement>(null);

  const effectiveNarrowAt = narrowAt ?? DEFAULT_NARROW_AT;
  const usesCustomNarrow = narrowAt !== undefined && narrowAt !== DEFAULT_NARROW_AT;
  const [customNarrow, setCustomNarrow] = useState(false);

  useEffect(() => {
    if (!usesCustomNarrow || typeof ResizeObserver === "undefined") {
      setCustomNarrow(false);
      return;
    }
    const el = wrapRef.current;
    if (!el) return;
    const check = (width: number) => setCustomNarrow(width <= effectiveNarrowAt);
    check(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        check(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [usesCustomNarrow, effectiveNarrowAt]);

  const hasSearch = Boolean(search);
  const hasFilters = Boolean(filters && filters.length > 0);
  const hasPagination = pageSize !== undefined;
  const hasQueryFeatures = hasSearch || hasFilters || hasPagination;
  const showControls = hasQueryFeatures && shouldShowControls(rows.length, controlsThreshold ?? DEFAULT_CONTROLS_THRESHOLD);
  const showToolbar = showControls && (hasSearch || hasFilters);

  const queryResult = useMemo(() => {
    if (!hasQueryFeatures) {
      return {
        pageRows: rows as T[],
        total: rows.length,
        filteredTotal: rows.length,
        pageCount: 1,
        page: 1,
        filterCounts: {} as Record<string, number>,
      };
    }
    return applyTableQuery(
      rows,
      {
        search: showControls ? searchText : "",
        filterKey: showControls ? filterKey : null,
        page: showControls ? page : 1,
        pageSize: showControls && pageSize !== undefined ? pageSize : null,
      },
      {
        match: search?.match,
        filters,
      },
    );
  }, [hasQueryFeatures, rows, showControls, searchText, filterKey, page, pageSize, search, filters]);

  const searchedTotal = useMemo(() => {
    if (!showToolbar || !hasFilters) return rows.length;
    const needle = searchText.trim().toLowerCase();
    if (!needle || !search?.match) return rows.length;
    let count = 0;
    for (const row of rows) {
      if (search.match(row, needle)) count += 1;
    }
    return count;
  }, [showToolbar, hasFilters, rows, searchText, search]);

  const isControlled = selected !== undefined;
  const rawSelected: ReadonlySet<string> = isControlled ? selected : internalSelected;

  const existingKeys = useMemo(
    () => (selectable ? rows.map((row, index) => rowKey(row, index)) : []),
    [selectable, rows, rowKey],
  );

  const effectiveSelected = useMemo(
    () => (selectable ? pruneSelection(rawSelected, existingKeys) : new Set<string>()),
    [selectable, rawSelected, existingKeys],
  );

  const updateSelection = (next: Set<string>) => {
    if (isControlled) {
      onSelectedChange?.(next);
    } else {
      setInternalSelected(next);
      onSelectedChange?.(next);
    }
  };

  useEffect(() => {
    if (!selectable) return;
    if (effectiveSelected.size === rawSelected.size) return;
    if (isControlled) {
      onSelectedChange?.(effectiveSelected);
    } else {
      setInternalSelected(effectiveSelected);
    }
  }, [selectable, effectiveSelected, rawSelected.size, isControlled, onSelectedChange]);

  const pageKeys = useMemo(
    () => (selectable ? queryResult.pageRows.map((row, index) => rowKey(row, index)) : []),
    [selectable, queryResult.pageRows, rowKey],
  );
  const allOnPageSelected =
    selectable && pageKeys.length > 0 && pageKeys.every((key) => effectiveSelected.has(key));

  const hasSecondary = columns.some((c) => c.priority === "secondary");
  const lastColIndex = columns.length - 1;
  const hasExplicitActionCol = lastColIndex >= 0 && columns[lastColIndex].align === "end" && Boolean(columns[lastColIndex].header);
  const hasTrailingActionCol = Boolean(rowMenu) || hasExplicitActionCol;
  const colSpan = columns.length + (selectable ? 1 : 0) + (rowMenu ? 1 : 0);

  const hasActiveFilter = showControls && (searchText.trim().length > 0 || filterKey !== null);
  const showEmpty =
    (rows.length === 0 && empty !== undefined) ||
    (hasQueryFeatures && queryResult.filteredTotal === 0 && hasActiveFilter);
  const showBulkBar = selectable && effectiveSelected.size > 0;
  // 只有一页时不显示分页条（两个禁用按钮只占地方）。
  const showPaginationBar = showControls && hasPagination && queryResult.pageCount > 1;

  const clearFilters = () => {
    setSearchText("");
    setFilterKey(null);
    setPage(1);
  };

  const wrapClass = wrapClassName ? `ui-table-wrap ${wrapClassName}` : "ui-table-wrap";
  const tableWrap = (
    <div
      ref={wrapRef}
      class={wrapClass}
      data-scrollable={maxHeight ? "true" : undefined}
      data-custom-narrow={usesCustomNarrow ? "true" : undefined}
      data-narrow={usesCustomNarrow ? (customNarrow ? "true" : "false") : undefined}
      style={maxHeight ? { maxHeight } : undefined}
    >
      {showEmpty ? (
        <div class="ui-table-empty" role="status">
          {empty !== undefined ? (
            empty
          ) : (
            <>
              <span class="ui-table-empty-text">{en ? "No matching items" : "没有匹配的项"}</span>
              <Button variant="secondary" size="sm" onClick={clearFilters}>
                {en ? "Clear filters" : "清除筛选"}
              </Button>
            </>
          )}
        </div>
      ) : (
        <table
          class="ui-table"
          data-fixed={fixedLayout ? "true" : undefined}
          data-has-secondary={hasSecondary ? "true" : undefined}
          data-has-menu={rowMenu ? "true" : undefined}
          aria-label={label}
        >
          <thead>
            <tr>
              {selectable ? (
                <th class="ui-table-check-col" scope="col">
                  <Checkbox
                    checked={allOnPageSelected}
                    indeterminate={!allOnPageSelected && pageKeys.some((key) => effectiveSelected.has(key))}
                    disabled={pageKeys.length === 0}
                    label={<span class="ui-sr-only">{en ? "Select all on page" : "全选本页"}</span>}
                    onChange={() => updateSelection(toggleAllOnPage(effectiveSelected, pageKeys))}
                  />
                </th>
              ) : null}
              {columns.map((c, idx) => {
                const isAction = Boolean(c.actions) || (hasTrailingActionCol && idx === lastColIndex && c.align === "end");
                return (
                  <th
                    key={c.key}
                    data-align={c.actions ? "end" : c.align}
                    data-priority={c.priority ?? "primary"}
                    data-action-col={isAction ? "true" : undefined}
                    style={c.width ? { width: c.width } : undefined}
                    scope="col"
                  >
                    {c.header}
                  </th>
                );
              })}
              {rowMenu ? (
                <th
                  class="ui-table-menu-col"
                  data-action-col="true"
                  scope="col"
                  aria-label={en ? "Actions" : "操作"}
                >
                  {/* 已有显式操作列（其表头已写「操作」）时这里只留读屏文字，避免可视「操作 操作」。 */}
                  {hasExplicitActionCol ? (
                    <span class="ui-sr-only">{en ? "More" : "更多"}</span>
                  ) : en ? (
                    "Actions"
                  ) : (
                    "操作"
                  )}
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {queryResult.pageRows.map((row, index) => {
              const key = rowKey(row, index);
              const expanded = Boolean(isExpanded?.(row) && renderExpanded);
              const menuItems = rowMenu ? rowMenu(row) : [];
              const isRowSelected = selectable && effectiveSelected.has(key);
              const rowClass = rowClassName?.(row);
              const tone = resolveRowTone(rowClass, rowTone?.(row));
              return (
                <Fragment key={key}>
                  <tr
                    class={rowClass}
                    data-tone={tone}
                    data-expanded={expanded ? "true" : undefined}
                    data-selected={isRowSelected ? "true" : undefined}
                    onClick={onRowClick ? () => onRowClick(row) : undefined}
                  >
                    {selectable ? (
                      <td
                        class="ui-table-check-col"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Checkbox
                          checked={isRowSelected}
                          label={<span class="ui-sr-only">{en ? "Select row" : "选择此行"}</span>}
                          onChange={() => updateSelection(toggleSelection(effectiveSelected, key))}
                        />
                      </td>
                    ) : null}
                    {columns.map((c, idx) => {
                      const priority = c.priority ?? "primary";
                      const isAction = Boolean(c.actions) || (hasTrailingActionCol && idx === lastColIndex && c.align === "end");
                      const cellContent = c.actions ? (
                        <span class="ui-table-actions">{c.render(row)}</span>
                      ) : (
                        c.render(row)
                      );
                      return (
                        <td
                          key={c.key}
                          data-align={c.actions ? "end" : c.align}
                          data-priority={priority}
                          data-action-col={isAction ? "true" : undefined}
                        >
                          {priority === "secondary" ? (
                            <>
                              <span class="ui-table-cell-label" aria-hidden="true">
                                {c.header}
                              </span>
                              <span class="ui-table-cell-value">{cellContent}</span>
                            </>
                          ) : (
                            cellContent
                          )}
                        </td>
                      );
                    })}
                    {rowMenu ? (
                      <td
                        class="ui-table-menu-col"
                        data-action-col="true"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {menuItems.length > 0 ? (
                          <Menu
                            label={en ? "More actions" : "更多操作"}
                            items={menuItems}
                            triggerClass="ui-icon-btn ghost sm ui-table-menu-btn"
                          />
                        ) : null}
                      </td>
                    ) : null}
                  </tr>
                  {expanded ? (
                    <tr key={`${key}:detail`} class="ui-table-detail-row">
                      <td colSpan={colSpan}>{renderExpanded!(row)}</td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );

  if (!showToolbar && !showBulkBar && !showPaginationBar) {
    return tableWrap;
  }

  return (
    <div class="ui-table-root">
      {showToolbar ? (
        <div class="ui-table-toolbar">
          {hasFilters ? (
            <div class="ui-table-filters" role="group" aria-label={en ? "Filter" : "筛选"}>
              <button
                type="button"
                class="ui-table-filter-chip"
                data-active={filterKey === null ? "true" : undefined}
                aria-pressed={filterKey === null ? "true" : "false"}
                onClick={() => {
                  setFilterKey(null);
                  setPage(1);
                }}
              >
                <span>{en ? "All" : "全部"}</span>
                <span class="ui-table-filter-count">{searchedTotal}</span>
              </button>
              {filters!.map((f) => {
                const active = filterKey === f.key;
                return (
                  <button
                    key={f.key}
                    type="button"
                    class="ui-table-filter-chip"
                    title={f.title}
                    data-active={active ? "true" : undefined}
                    aria-pressed={active ? "true" : "false"}
                    onClick={() => {
                      setFilterKey(active ? null : f.key);
                      setPage(1);
                    }}
                  >
                    <span>{f.label}</span>
                    <span class="ui-table-filter-count">{queryResult.filterCounts[f.key] ?? 0}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
          {hasSearch ? (
            <div class="ui-table-search">
              <SearchInput
                value={searchText}
                placeholder={search!.placeholder ?? (en ? "Search" : "搜索")}
                en={en}
                onValueInput={(next) => {
                  setSearchText(next);
                  setPage(1);
                }}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {showBulkBar ? (
        <div class="ui-table-bulk" role="region" aria-label={en ? "Bulk actions" : "批量操作"}>
          <span class="ui-table-bulk-count">
            {en ? `${effectiveSelected.size} selected` : `已选 ${effectiveSelected.size} 项`}
          </span>
          <div class="ui-table-bulk-actions">
            {bulkActions?.map((action) => (
              <Button
                key={action.key}
                variant="secondary"
                size="sm"
                class={action.danger ? "ui-btn-danger-outline" : undefined}
                onClick={() => action.onRun([...effectiveSelected])}
              >
                {action.label}
              </Button>
            ))}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => updateSelection(new Set())}
            >
              {en ? "Clear selection" : "取消选择"}
            </Button>
          </div>
        </div>
      ) : null}

      {tableWrap}

      {showPaginationBar ? (
        <div class="ui-table-pagination">
          <span class="ui-table-page-info">
            {en
              ? `Page ${queryResult.page} of ${queryResult.pageCount} · ${queryResult.filteredTotal} total`
              : `第 ${queryResult.page}/${queryResult.pageCount} 页 · 共 ${queryResult.filteredTotal} 条`}
          </span>
          <div class="ui-table-page-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={queryResult.page <= 1}
              onClick={() => setPage(Math.max(1, queryResult.page - 1))}
            >
              {en ? "Previous" : "上一页"}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={queryResult.page >= queryResult.pageCount}
              onClick={() => setPage(Math.min(queryResult.pageCount, queryResult.page + 1))}
            >
              {en ? "Next" : "下一页"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
