/** 批量操作完成后保留失败项的勾选状态，成功项移出；不会新增原本未勾选的项。 */
export function remainingSelection(
  selected: ReadonlySet<string>,
  failedIds: readonly number[],
): Set<string> {
  if (failedIds.length === 0 || selected.size === 0) return new Set();
  const failed = new Set(failedIds.map((id) => String(id)));
  const next = new Set<string>();
  for (const key of selected) {
    if (failed.has(key)) next.add(key);
  }
  return next;
}

const TERMS_CHECK_COL_PX = 40;
const TERMS_MENU_COL_PX = 44;

export interface TermsFixedColumnWidths {
  translation: number;
  source: number;
  status: number;
  actions: number;
}

export function getTermsFixedColumnWidths(en: boolean): TermsFixedColumnWidths {
  return {
    translation: 156,
    source: en ? 72 : 64,
    status: 140,
    actions: en ? 128 : 116,
  };
}

export function computeTermsColumnWidths(
  tableWidth: number,
  en = false,
): { en: number } & TermsFixedColumnWidths {
  const fixed = getTermsFixedColumnWidths(en);
  const used =
    TERMS_CHECK_COL_PX +
    TERMS_MENU_COL_PX +
    fixed.translation +
    fixed.source +
    fixed.status +
    fixed.actions;
  return {
    en: Math.max(0, tableWidth - used),
    ...fixed,
  };
}
