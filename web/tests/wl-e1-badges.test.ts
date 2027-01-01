import assert from "node:assert/strict";
import { test } from "node:test";
import { computeNavBadges } from "../src/nav-badges";
import { buildNavGroups } from "../src/routes";
import type { DeploymentView } from "../src/types";

function makeDeployment(id: string, state: string): DeploymentView {
  return {
    id,
    model: "hy-mt",
    backend: "cpu",
    auto_start: false,
    idle_minutes: 10,
    tuning: {},
    fingerprint: "fp",
    status: {
      state,
      backend: "cpu",
      model: "hy-mt",
      revision: "r1",
      updated_at: "2026-12-27T00:00:00Z",
      active: 0,
      requests: 0,
    },
  };
}

test("WL-E1: 失败实例标 fault，仅有运行中部署标 info 计数，无实例无角标", () => {
  const failed = computeNavBadges({
    deployments: [makeDeployment("d1", "failed")],
    runningDeployments: 0,
  });
  assert.deepEqual(failed["local-models"], { label: "!", tone: "fault" });

  const groupsFailed = buildNavGroups("zh-CN", failed);
  const localItemFailed = groupsFailed.flatMap((g) => g.items).find((i) => i.id === "local-models");
  assert.equal(localItemFailed?.badgeLabel, "!");
  assert.equal(localItemFailed?.tone, "fault");

  const running = computeNavBadges({
    deployments: [makeDeployment("d1", "running"), makeDeployment("d2", "stopped")],
    runningDeployments: 1,
  });
  assert.deepEqual(running["local-models"], { count: 1, tone: "info" });

  const empty = computeNavBadges({
    deployments: [],
    runningDeployments: 0,
  });
  assert.equal(empty["local-models"], undefined);
});
