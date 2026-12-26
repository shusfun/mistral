import { test } from "node:test";
import assert from "node:assert/strict";
import { STATUS_STATES, statusLabel } from "../src/ui/status-text";
import { dangerConfirmReady } from "../src/ui/danger-rules";

test("STATUS_STATES: 包含全部 7 态且无重复", () => {
  assert.deepEqual(
    [...STATUS_STATES],
    ["ok", "active", "queued", "attention", "fault", "off", "unknown"],
  );
  assert.equal(new Set(STATUS_STATES).size, 7);
});

test("statusLabel: 7 态中英文各一遍且互不相同", () => {
  const expectedZh = {
    ok: "正常",
    active: "进行中",
    queued: "排队",
    attention: "需留意",
    fault: "故障",
    off: "停用",
    unknown: "未知",
  } as const;
  const expectedEn = {
    ok: "OK",
    active: "Active",
    queued: "Queued",
    attention: "Attention",
    fault: "Fault",
    off: "Off",
    unknown: "Unknown",
  } as const;

  const zhLabels = STATUS_STATES.map((state) => statusLabel(state, "zh-CN"));
  const enLabels = STATUS_STATES.map((state) => statusLabel(state, "en"));

  assert.equal(new Set(zhLabels).size, 7);
  assert.equal(new Set(enLabels).size, 7);

  for (const state of STATUS_STATES) {
    assert.equal(statusLabel(state, "zh-CN"), expectedZh[state]);
    assert.equal(statusLabel(state), expectedZh[state]);
    assert.equal(statusLabel(state, "en"), expectedEn[state]);
    assert.equal(statusLabel(state, "en-US"), expectedEn[state]);
  }
});

test("dangerConfirmReady: single/bulk 直接就绪，global 严格匹配 confirmName", () => {
  assert.equal(dangerConfirmReady("global", "mistral", "mistra"), false);
  assert.equal(dangerConfirmReady("global", "mistral", "mistral "), false);
  assert.equal(dangerConfirmReady("global", "mistral", "mistral"), true);
  assert.equal(dangerConfirmReady("global", undefined, ""), false);
  assert.equal(dangerConfirmReady("global", "", ""), false);
  assert.equal(dangerConfirmReady("single", undefined, ""), true);
  assert.equal(dangerConfirmReady("bulk", undefined, ""), true);
});
