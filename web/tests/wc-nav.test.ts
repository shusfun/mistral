import { test } from "node:test";
import assert from "node:assert/strict";
import { computeNavBadges } from "../src/nav-badges";
import { buildNavGroups } from "../src/routes";

test("wc-nav: computeNavBadges 计算运行中本地模型徽章", () => {
  const b1 = computeNavBadges({ runningDeployments: 1 });
  assert.deepEqual(b1["local-models"], { count: 1, tone: "info" });

  const b2 = computeNavBadges({ runningDeployments: 0 });
  assert.equal(b2["local-models"], undefined);
});

test("wc-nav: buildNavGroups 返回保留的 1 组 3 项（translate / local-models / glossary）", () => {
  const badges = computeNavBadges({ runningDeployments: 1 });
  const zhGroups = buildNavGroups("zh-CN", badges);
  assert.equal(zhGroups.length, 1);
  assert.deepEqual(
    zhGroups.map((g) => g.items.map((i) => i.id)),
    [["translate", "local-models", "glossary"]],
  );
  const allItems = zhGroups.flatMap((g) => g.items);
  assert.equal(allItems.length, 3);
  assert.equal(allItems.find((i) => i.id === "local-models")?.badge, 1);
  assert.equal(allItems.find((i) => i.id === "local-models")?.tone, "info");

  const enGroups = buildNavGroups("en-US", badges);
  assert.equal(enGroups[0].items[0].label, "Translate");
  assert.equal(enGroups[0].items[1].label, "Raw Engine /ui");
  assert.equal(enGroups[0].items[2].label, "Pack Upload");
});
