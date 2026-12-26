// 纯函数表格查询与选择模型（无 DOM 依赖，便于单测）。

export interface TableFilter<T> {
  key: string;
  label: string;
  /** 悬停说明，例如「可与来源重叠」。 */
  title?: string;
  test: (row: T) => boolean;
}

export interface TableQuery {
  search: string;
  filterKey: string | null;
  page: number;
  pageSize: number | null;
}

export function applyTableQuery<T>(
  rows: readonly T[],
  q: TableQuery,
  opts: {
    match?: (row: T, needle: string) => boolean;
    filters?: readonly TableFilter<T>[];
  },
): {
  pageRows: T[];
  total: number;
  filteredTotal: number;
  pageCount: number;
  page: number;
  filterCounts: Record<string, number>;
} {
  const total = rows.length;
  const needle = q.search.trim().toLowerCase();
  const searchedRows =
    needle.length > 0 && opts.match
      ? rows.filter((row) => opts.match!(row, needle))
      : rows.slice();

  const filterCounts: Record<string, number> = {};
  const filters = opts.filters ?? [];
  for (const f of filters) {
    let count = 0;
    for (const row of searchedRows) {
      if (f.test(row)) count += 1;
    }
    filterCounts[f.key] = count;
  }

  let filteredRows = searchedRows;
  if (q.filterKey !== null && filters.length > 0) {
    const activeFilter = filters.find((f) => f.key === q.filterKey);
    if (activeFilter) {
      filteredRows = searchedRows.filter(activeFilter.test);
    }
  }

  const filteredTotal = filteredRows.length;
  if (q.pageSize === null || !Number.isFinite(q.pageSize) || q.pageSize <= 0) {
    return {
      pageRows: filteredRows,
      total,
      filteredTotal,
      pageCount: 1,
      page: 1,
      filterCounts,
    };
  }

  const size = Math.max(1, Math.floor(q.pageSize));
  const pageCount = Math.max(1, Math.ceil(filteredTotal / size));
  const rawPage = Number.isFinite(q.page) ? Math.floor(q.page) : 1;
  const page = Math.min(Math.max(1, rawPage), pageCount);
  const start = (page - 1) * size;
  const pageRows = filteredRows.slice(start, start + size);

  return {
    pageRows,
    total,
    filteredTotal,
    pageCount,
    page,
    filterCounts,
  };
}

export type DataTableRowTone = "fault" | "attention" | "accent";

/** 统一宽窄屏行底色语义属性：显式 rowTone 优先，其次兼容现有 *-row-fault / *-row-pending 类名。 */
export function resolveRowTone(
  rowClass?: string,
  explicitTone?: DataTableRowTone,
): DataTableRowTone | undefined {
  if (explicitTone) return explicitTone;
  if (!rowClass) return undefined;
  if (/\b\S*-row-fault\b/.test(rowClass)) return "fault";
  if (/\b\S*-row-pending\b/.test(rowClass)) return "accent";
  return undefined;
}

export function shouldShowControls(totalRows: number, threshold = 5): boolean {
  return totalRows >= threshold;
}

export function toggleSelection(selected: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(selected);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  return next;
}

export function toggleAllOnPage(
  selected: ReadonlySet<string>,
  pageKeys: readonly string[],
): Set<string> {
  const next = new Set(selected);
  if (pageKeys.length === 0) return next;
  const allSelected = pageKeys.every((key) => next.has(key));
  if (allSelected) {
    for (const key of pageKeys) next.delete(key);
  } else {
    for (const key of pageKeys) next.add(key);
  }
  return next;
}

export function pruneSelection(
  selected: ReadonlySet<string>,
  existingKeys: readonly string[],
): Set<string> {
  const existing = new Set(existingKeys);
  const next = new Set<string>();
  for (const key of selected) {
    if (existing.has(key)) next.add(key);
  }
  return next;
}
