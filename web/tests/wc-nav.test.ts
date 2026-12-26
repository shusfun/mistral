import { test } from "node:test";
import assert from "node:assert/strict";
import { computeNavBadges } from "../src/nav-badges";
import { buildNavGroups } from "../src/routes";

test("wc-nav: computeNavBadges 新严重度与待审批拆分到 pending", () => {
  const b1 = computeNavBadges({
    routeHealth: {
      ch_a: { state: "failed" },
      ch_b: { state: "cooldown" },
    },
    pendingPairings: [{ status: "pending" }, { status: "approved" }],
    pendingGlossary: 3,
    runningOps: 2,
    runningDeployments: 1,
  });
  assert.deepEqual(b1.channels, { count: 2, tone: "attention" });
  assert.deepEqual(b1.glossary, { count: 3, tone: "info" });
  // WL 视觉复审 A#4 规则变更：待审批是需操作不是故障，改用 attention。
  assert.deepEqual(b1.pending, { count: 1, tone: "attention" });
  assert.equal(b1.tasks, 2);
  assert.deepEqual(b1["local-models"], { count: 1, tone: "info" });
  assert.equal("connection" in b1, false);

  const b2 = computeNavBadges({
    routeHealth: {
      ch_a: { state: "cooldown" },
      ch_b: { state: "half_open" },
    },
    pendingPairings: [],
    runningOps: 0,
    runningDeployments: 0,
  });
  assert.deepEqual(b2.channels, { count: 2, tone: "attention" });
  assert.equal(b2.glossary, undefined);
  assert.equal(b2.pending, undefined);
  assert.equal(b2.tasks, undefined);
  assert.equal(b2["local-models"], undefined);
});

test("wc-nav: buildNavGroups 返回 3 组 8 项且顺序与 id 精确匹配", () => {
  const badges = computeNavBadges({
    routeHealth: { ch_a: { state: "failed" } },
    pendingPairings: [{ status: "pending" }],
    pendingGlossary: 4,
    runningOps: 2,
    runningDeployments: 1,
  });
  const zhGroups = buildNavGroups("zh-CN", badges);
  assert.equal(zhGroups.length, 3);
  assert.deepEqual(
    zhGroups.map((g) => g.label),
    ["工作台", "翻译引擎", "系统"],
  );
  assert.deepEqual(
    zhGroups.map((g) => g.items.map((i) => i.id)),
    [
      ["overview", "translate"],
      ["channels", "local-models", "glossary"],
      ["connection", "cache", "tasks"],
    ],
  );
  const allItems = zhGroups.flatMap((g) => g.items);
  assert.equal(allItems.length, 8);
  assert.equal(allItems.find((i) => i.id === "channels")?.badge, 1);
  assert.equal(allItems.find((i) => i.id === "channels")?.tone, "attention");
  assert.equal(allItems.find((i) => i.id === "local-models")?.badge, 1);
  assert.equal(allItems.find((i) => i.id === "local-models")?.tone, "info");
  assert.equal(allItems.find((i) => i.id === "glossary")?.badge, 4);
  assert.equal(allItems.find((i) => i.id === "glossary")?.tone, "info");
  assert.equal(allItems.find((i) => i.id === "connection")?.badge, undefined);
  assert.equal(allItems.find((i) => i.id === "tasks")?.badge, 2);

  const enGroups = buildNavGroups("en-US", badges);
  assert.deepEqual(
    enGroups.map((g) => g.label),
    ["Workbench", "Translation engine", "System"],
  );
  assert.equal(enGroups[1].items[1].label, "Local models");
  assert.equal(enGroups[1].items[2].label, "Glossary");
  assert.equal(enGroups[2].items[2].label, "Tasks & logs");
});
