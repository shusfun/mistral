import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const settingsCssPath = path.resolve(here, "../src/pages/settings/settings.css");
const runtimeGroupPath = path.resolve(here, "../src/pages/settings/RuntimeGroup.tsx");
const settingsPagePath = path.resolve(here, "../src/pages/SettingsPage.tsx");

function readText(filePath: string): string {
  return fs.readFileSync(filePath, "utf8");
}

function extractBlock(css: string, selectorStart: string): string {
  const idx = css.indexOf(selectorStart);
  assert.notEqual(idx, -1, `未找到 CSS 块: ${selectorStart}`);
  const open = css.indexOf("{", idx);
  assert.notEqual(open, -1, `未找到 CSS 块左大括号: ${selectorStart}`);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(idx, i + 1);
    }
  }
  assert.fail(`CSS 块未闭合: ${selectorStart}`);
}

test("settings.css: .st-nav 使用 position: sticky 与 var(--z-sticky)，且不再包含 .st-side-note", () => {
  const css = readText(settingsCssPath);
  const navBlock = extractBlock(css, ".st-nav {");
  assert.match(navBlock, /position:\s*sticky;/, ".st-nav 必须保持 position: sticky");
  assert.match(navBlock, /z-index:\s*var\(--z-sticky\);/, ".st-nav 必须使用 var(--z-sticky)");
  assert.match(navBlock, /top:\s*var\(--space-\d+\);/, ".st-nav top 偏移必须使用现有间距变量");
  assert.equal(css.includes(".st-side-note"), false, "settings.css 不应再保留 .st-side-note");
});

test("settings.css: 分组锚点含 scroll-margin-top，900px 媒体查询改为顶部横向可滚动导航", () => {
  const css = readText(settingsCssPath);
  const anchorBlock = extractBlock(css, ".st-group-anchor {");
  assert.match(anchorBlock, /scroll-margin-top:\s*var\(--space-\d+\);/);

  const media900 = extractBlock(css, "@media (max-width: 900px)");
  assert.match(media900, /grid-template-columns:\s*minmax\(0,\s*1fr\);/, "900px 下内容应全宽单列");
  assert.match(media900, /position:\s*sticky;/, "900px 下导航应保持 sticky");
  assert.doesNotMatch(media900, /position:\s*static;/, "900px 下导航不应退回 static");
  assert.match(media900, /z-index:\s*var\(--z-sticky\);/, "900px 下导航应使用 var(--z-sticky)");
  assert.match(media900, /flex-direction:\s*row;/, "900px 下导航应改为横向排布");
  assert.match(media900, /overflow-x:\s*auto;/, "900px 下横向导航应支持横向滚动");
  assert.match(media900, /white-space:\s*nowrap;/, "900px 下横向导航项不应折行");
  assert.match(media900, /scroll-margin-top:/, "900px 下分组锚点需适配顶部 sticky 区域高度");
});

test("RuntimeGroup.tsx: 空闲停止说明与 0 值标签位于 SettingRow description（标题下方）且无 st-side-note", () => {
  const src = readText(runtimeGroupPath);
  assert.equal(src.includes("st-side-note"), false, "RuntimeGroup.tsx 不应再使用 st-side-note");

  const idleStart = src.indexOf('visibleItems.has("idle_minutes")');
  const maxRunStart = src.indexOf('visibleItems.has("max_running_deployments")');
  assert.notEqual(idleStart, -1);
  assert.notEqual(maxRunStart, -1);
  const idleSection = src.slice(idleStart, maxRunStart);

  const descIdx = idleSection.indexOf("description={");
  const stepperIdx = idleSection.indexOf("<NumberStepper");
  assert.notEqual(descIdx, -1, "idle_minutes 行应通过 SettingRow description 展示说明");
  assert.ok(descIdx < stepperIdx, "说明与不自动停止标签应在标题下方（步进器之前）");

  const descSlice = idleSection.slice(descIdx, stepperIdx);
  assert.ok(descSlice.includes("停止后释放显存"), "正常态说明应在 description 中");
  assert.ok(descSlice.includes("不自动停止"), "0 值标签应在 description 中");
});

test("SettingsPage.tsx: 搜索框放在 sticky .st-nav 容器内，导航按钮在 nav landmark 内", () => {
  const src = readText(settingsPagePath);
  const navContainerIdx = src.indexOf('class="st-nav"');
  const searchIdx = src.indexOf('class="st-search-bar"');
  const navListIdx = src.indexOf('class="st-nav-list"');
  const contentIdx = src.indexOf('class="st-content"');

  assert.notEqual(navContainerIdx, -1);
  assert.notEqual(searchIdx, -1);
  assert.notEqual(navListIdx, -1);
  assert.notEqual(contentIdx, -1);
  assert.ok(
    navContainerIdx < searchIdx && searchIdx < navListIdx && navListIdx < contentIdx,
    "st-search-bar 应位于 .st-nav 内且在 .st-nav-list 上方",
  );
});
