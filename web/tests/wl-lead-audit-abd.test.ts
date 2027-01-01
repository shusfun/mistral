import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

test("WL-A1: 收起侧栏（≤900）角标改为小圆点，不显示数字压图标；需关注与中性不同形", () => {
  const css = read("ui/shell.css");
  const mq = css.slice(css.indexOf("@media (max-width: 900px)"));
  assert.match(mq, /\.mg-nav-count\s*\{[^}]*font-size:\s*0/, "收起态角标不显示数字");
  assert.match(mq, /\.mg-nav-count\s*\{[^}]*width:\s*8px/);
  assert.match(mq, /\.mg-nav-count\[data-tone="info"\]\s*\{[^}]*background:\s*transparent/, "中性角标为空心环");
});
