import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatInstanceFootprint,
  formatInstanceFootprintCell,
  formatInstancePort,
  formatInstancePortCell,
} from "../src/pages/local-models/instances-view";
import type { CatalogAsset, DeploymentView } from "../src/types";

function makeDep(overrides: Partial<DeploymentView> = {}): DeploymentView {
  return {
    id: "default",
    default: true,
    model: "fixture.gguf",
    model_version: "v1",
    backend: "cpu",
    auto_start: true,
    idle_minutes: 30,
    tuning: {},
    fingerprint: "fp",
    status: {
      state: "running",
      backend: "cpu",
      model: "fixture.gguf",
      revision: "rev1",
      updated_at: "2026-12-27T00:00:00Z",
      active: 0,
      requests: 0,
    },
    ...overrides,
  };
}

test("WH-E3 #10: 实例行缺失占用/端口统一显示「—」并带暂无数据 title，有 port 显示真实端口", () => {
  const models: CatalogAsset[] = [];

  // 运行态但无 port、无匹配模型大小 → 统一「—」+ title="暂无数据"
  const runningNoData = makeDep({ port: undefined });
  assert.equal(formatInstanceFootprint(runningNoData, models, "zh-CN"), "—");
  assert.deepEqual(formatInstanceFootprintCell(runningNoData, models, "zh-CN"), {
    text: "—",
    title: "暂无数据",
    missing: true,
  });
  assert.deepEqual(formatInstanceFootprintCell(runningNoData, models, "en"), {
    text: "—",
    title: "No data",
    missing: true,
  });

  assert.equal(formatInstancePort(runningNoData, "zh-CN"), "—");
  assert.equal(formatInstancePort(runningNoData, "en"), "—");
  assert.deepEqual(formatInstancePortCell(runningNoData, "zh-CN"), {
    text: "—",
    title: "暂无数据",
    missing: true,
  });
  assert.deepEqual(formatInstancePortCell(runningNoData, "en"), {
    text: "—",
    title: "No data",
    missing: true,
  });

  // 有有效 port → 显示真实端口，无 missing title
  const withPort = makeDep({ port: 18080 });
  assert.equal(formatInstancePort(withPort, "zh-CN"), "18080");
  assert.deepEqual(formatInstancePortCell(withPort, "zh-CN"), {
    text: "18080",
    title: undefined,
    missing: false,
  });

  // 边界：0 或负数端口视为缺失
  for (const badPort of [0, -1, Number.NaN]) {
    const dep = makeDep({ port: badPort });
    assert.equal(formatInstancePort(dep, "zh-CN"), "—");
  }

  // 停止态无 port → 「—」+ 暂无数据
  const stopped = makeDep({
    port: undefined,
    status: { ...makeDep().status, state: "stopped" },
  });
  assert.deepEqual(formatInstancePortCell(stopped, "zh-CN"), {
    text: "—",
    title: "暂无数据",
    missing: true,
  });
});
