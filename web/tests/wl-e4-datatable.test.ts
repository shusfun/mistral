import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import * as tableModel from "../src/ui/data-table-model";

const webRoot = resolve(import.meta.dirname, "..");

type ResolveRowToneFn = (
  rowClass?: string | undefined,
  explicitTone?: string | undefined,
) => string | undefined;

test("WL-E4 #2: DataTable 有 rowMenu 时表头渲染可视「操作」/「Actions」文字且 th 不被 max-width:44px 截断", () => {
  const tsx = readFileSync(resolve(webRoot, "src/ui/data-table.tsx"), "utf8");
  const css = readFileSync(resolve(webRoot, "src/ui/primitives.css"), "utf8");

  // WL 视觉复审 C #1 规则变更：表格已有显式 end 对齐操作列（表头已写「操作」）时，菜单列只留读屏文字，
  // 否则才可视写「操作」/「Actions」，避免「操作 操作」。
  const thStart = tsx.indexOf('class="ui-table-menu-col"');
  const thBlock = tsx.slice(thStart, tsx.indexOf("</th>", thStart));
  assert.match(thBlock, /aria-label=\{en \? "Actions" : "操作"\}/);
  assert.match(thBlock, /hasExplicitActionCol \?/);
  assert.match(thBlock, /"Actions"[\s\S]*"操作"/, "无显式操作列时菜单列表头应可视写「操作」/「Actions」");
  assert.match(
    css,
    /th\.ui-table-menu-col\s*\{[\s\S]*?white-space:\s*nowrap;/,
    "th.ui-table-menu-col 应禁止折行并留足宽度",
  );
});

test("WL-E4 #2: resolveRowTone 统一推导失败/强调行 data-tone，且 DataTable 与 CSS 在宽窄屏使用同一属性铺满整行底色", () => {
  const resolveTone = (tableModel as Record<string, unknown>).resolveRowTone as
    | ResolveRowToneFn
    | undefined;
  assert.equal(typeof resolveTone, "function", "data-table-model.ts 应导出 resolveRowTone");

  assert.equal(resolveTone!("tl-row-fault"), "fault");
  assert.equal(resolveTone!("custom tl-row-fault"), "fault");
  assert.equal(resolveTone!("glp-row-pending"), "accent");
  assert.equal(resolveTone!("stats-clickable-row"), undefined);
  assert.equal(resolveTone!(undefined), undefined);
  assert.equal(resolveTone!("tl-row-fault", "attention"), "attention");

  const tsx = readFileSync(resolve(webRoot, "src/ui/data-table.tsx"), "utf8");
  assert.match(tsx, /data-tone=\{[^}]*\}/, "DataTable <tr> 应输出 data-tone 属性（宽窄屏同一 DOM）");

  const css = readFileSync(resolve(webRoot, "src/ui/primitives.css"), "utf8");
  assert.match(
    css,
    /\.ui-table\s+tbody\s+tr\[data-tone="fault"\]\s*\{[^}]*background:\s*var\(--status-fault-soft\)/,
    "失败行底色应画在 tr[data-tone=\"fault\"] 上，保证宽屏与窄屏 flex 两行布局底色一致",
  );
  assert.match(
    css,
    /\.ui-table\s+tbody\s+tr\[data-tone="fault"\]\s*>\s*td\s*\{[^}]*background:\s*transparent/,
    "tr[data-tone=\"fault\"] 子 td 应为透明背景，避免窄屏碎块与宽屏双重叠加",
  );
});

test("WL-E4 #3: primitives.css 提升禁用按钮文字与描边对比度且使用语义变量", () => {
  const css = readFileSync(resolve(webRoot, "src/ui/primitives.css"), "utf8");
  assert.match(
    css,
    /button:disabled[\s\S]*?opacity:\s*1;[\s\S]*?border-color:\s*var\(--color-border-strong\)/,
    "禁用描边按钮应去掉低透明度并保留清晰边框",
  );
  assert.match(
    css,
    /button\.ghost:disabled[\s\S]*?opacity:\s*(0\.(?:8[5-9]|9\d?)|1)\b/,
    "禁用 ghost 按钮透明度应提升至 >= 0.85 以保证对比度",
  );
});
