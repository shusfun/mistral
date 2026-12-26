import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const webRoot = resolve(import.meta.dirname, "..");

test("WH-E1 #4: DataTable 传 rowMenu 时表头始终含固定宽菜单列（空标签 + aria-label=操作/Actions），且与每行列数一致", () => {
  const tsx = readFileSync(resolve(webRoot, "src/ui/data-table.tsx"), "utf8");
  const css = readFileSync(resolve(webRoot, "src/ui/primitives.css"), "utf8");

  // 1. 表头菜单列必须在传了 rowMenu 时始终渲染，带空标签 + aria-label="操作" / "Actions"
  assert.match(
    tsx,
    /<th[\s\S]*?class="ui-table-menu-col"[\s\S]*?aria-label=\{en \? "Actions" : "操作"\}/,
    "表头菜单列应使用 aria-label={en ? \"Actions\" : \"操作\"}",
  );

  // 2. 数据行即使 menuItems 为空也始终渲染占位 <td class="ui-table-menu-col" ...>
  assert.match(
    tsx,
    /\{rowMenu \? \(\s*<td[\s\S]*?class="ui-table-menu-col"/,
    "传 rowMenu 时每行（含空菜单行）都应渲染占位 td.ui-table-menu-col",
  );

  // 3. 表头与数据行条件对称：两者都由 rowMenu 控制，且列数计算包含 rowMenu
  const headerCond = tsx.match(/\{rowMenu \? \(\s*<th[^>]*ui-table-menu-col/g) ?? [];
  const cellCond = tsx.match(/\{rowMenu \? \(\s*<td[^>]*ui-table-menu-col/g) ?? [];
  assert.equal(headerCond.length, 1, "thead 中应恰好有一处 rowMenu 菜单列");
  assert.equal(cellCond.length, 1, "tbody tr 中应恰好有一处 rowMenu 菜单占位列");
  assert.match(tsx, /const colSpan = columns\.length \+ \(selectable \? 1 : 0\) \+ \(rowMenu \? 1 : 0\);/);

  // 4. 末列 align:"end" 即使同时传了 rowMenu，也应标记为操作对齐列，且 CSS 提供固定宽度菜单列与右对齐操作槽位
  assert.match(css, /\.ui-table-menu-col\s*\{[\s\S]*?width:\s*44px;[\s\S]*?min-width:\s*44px;/);
  assert.match(css, /\.ui-table-actions\s*\{[\s\S]*?justify-content:\s*flex-end;/);
});
