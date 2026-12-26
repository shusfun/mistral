// WL 视觉复审 C 高优先级复现：
// ①客户端表头出现「操作 操作」：表格自带 end 对齐操作列，又加了行尾菜单列，两列都可视写「操作」。
// ②区块/页头右上角孤立无标签「…」：只有一个操作时应直接给带名字的按钮；多个操作时触发器要有可视文字。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

test("WL-C1: 已有 end 对齐操作列时，行尾菜单列表头只给读屏文字，不再可视重复「操作」", () => {
  const src = read("ui/data-table.tsx");
  const start = src.indexOf('class="ui-table-menu-col"');
  const block = src.slice(start, src.indexOf("</th>", start));
  assert.match(block, /hasExplicitActionCol/, "菜单列表头应按是否已有显式操作列决定是否可视");
  assert.match(block, /ui-sr-only/);
});

test("WL-C2: 单一操作的区块菜单改成带名字的直达按钮", () => {
  const api = read("pages/connection/LocalApiTab.tsx");
  assert.doesNotMatch(api, /<Menu\b/, "本机 API 区块只有「轮换 Token」一项，不应再藏进「…」");
  assert.match(api, /轮换 Token/);
  const cache = read("pages/CachePage.tsx");
  assert.doesNotMatch(cache, /<Menu\b/, "缓存页头只有「清空全部缓存」一项，不应再藏进「…」");
  assert.match(cache, /清空全部缓存/);
});

test("WL-C2: 多操作的区块菜单触发器有可视文字", () => {
  const menu = read("ui/overlays.tsx");
  assert.match(menu, /text\?: string/, "Menu 应支持可视文字触发器");
  const clients = read("pages/connection/ClientsTab.tsx");
  const start = clients.indexOf("<Menu");
  const block = clients.slice(start, clients.indexOf("/>", start));
  assert.match(block, /text=\{/);
});
