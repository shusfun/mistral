// WL 视觉复审 A/B/D 回修复现（管家自修部分）：
// A#1/#10 收起侧栏两位数角标压住图标、故障与需关注同形；A#4 待审批用红色与真实故障抢色；
// B#4 页内「术语表 22」标签角标仍是需关注棕色；B#7 「每 N 小时」；D#3 「检查更新」是全页唯一实心主按钮。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { computeNavBadges } from "../src/nav-badges";

const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

test("WL-A1: 收起侧栏（≤900）角标改为小圆点，不显示数字压图标；需关注与中性不同形", () => {
  const css = read("ui/shell.css");
  const mq = css.slice(css.indexOf("@media (max-width: 900px)"));
  assert.match(mq, /\.mg-nav-count\s*\{[^}]*font-size:\s*0/, "收起态角标不显示数字");
  assert.match(mq, /\.mg-nav-count\s*\{[^}]*width:\s*8px/);
  assert.match(mq, /\.mg-nav-count\[data-tone="info"\]\s*\{[^}]*background:\s*transparent/, "中性角标为空心环");
});

test("WL-A4: 待审批角标为需关注（attention），红色只留给真实故障", () => {
  const badges = computeNavBadges({
    pendingPairings: [{ status: "pending" }],
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.deepEqual(badges.pending, { count: 1, tone: "attention" });
});

test("WL-B4: 页内标签计数支持 info，术语表待确认用 info", () => {
  assert.match(read("ui/page-tabs.tsx"), /tone\?: "fault" \| "attention" \| "info"/);
  assert.match(read("ui/primitives.css"), /\.ui-page-tab-count\[data-tone="info"\]/);
  const page = read("pages/glossary/GlossaryPage.tsx");
  const start = page.indexOf('key: "terms"');
  assert.match(page.slice(start, start + 200), /tone: "info"/);
});

test("WL-B7: 整理频率不露「每 N 小时」", () => {
  assert.doesNotMatch(read("pages/glossary/CurateTab.tsx"), /每 N 小时|Every N hours/);
});

test("WL-D3: 「检查更新」不是实心主按钮", () => {
  const src = read("pages/settings/UpdateGroup.tsx");
  const i = src.indexOf('"检查更新"');
  const block = src.slice(src.lastIndexOf("<Button", i), i);
  assert.doesNotMatch(block, /variant="primary"/);
});
