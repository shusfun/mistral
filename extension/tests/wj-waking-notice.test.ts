import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePageError, shortErrorTitle } from "../src/inpage/errors-lite";

const ENGINE_COOLDOWN_CODES = [
  "ENGINE_OUT_OF_MEMORY",
  "ENGINE_DRIVER_TOO_OLD",
  "ENGINE_MODEL_CORRUPT",
  "ENGINE_PORT_CONFLICT",
] as const;

test("errors-lite: 4 ENGINE_* codes have zh/en copy and match LOCAL_RUNTIME_COOLDOWN title", () => {
  const expectedZhTitle = shortErrorTitle("LOCAL_RUNTIME_COOLDOWN", "zh-CN");
  const expectedEnTitle = shortErrorTitle("LOCAL_RUNTIME_COOLDOWN", "en");

  for (const code of ENGINE_COOLDOWN_CODES) {
    const zh = resolvePageError(code, "zh-CN");
    const en = resolvePageError(code, "en");
    assert.notEqual(zh.message, "翻译未能完成。", `missing zh message for ${code}`);
    assert.notEqual(en.message, "Translation did not complete.", `missing en message for ${code}`);
    assert.equal(shortErrorTitle(code, "zh-CN"), expectedZhTitle, `zh title mismatch for ${code}`);
    assert.equal(shortErrorTitle(code, "en"), expectedEnTitle, `en title mismatch for ${code}`);
  }
});

test("errors-lite: MANAGER_OFFLINE mentions both mistral and Berth", () => {
  const zh = resolvePageError("MANAGER_OFFLINE", "zh-CN");
  const en = resolvePageError("MANAGER_OFFLINE", "en");
  assert.match(zh.message, /mistral/);
  assert.match(zh.message, /Berth/);
  assert.match(en.message, /mistral/);
  assert.match(en.message, /Berth/);
});

test("stream-policy: isWakingStage identifies berth_waking/waking stage events only", async () => {
  const policy = (await import("../src/inpage/stream-policy")) as Record<string, unknown>;
  assert.equal(typeof policy.isWakingStage, "function", "isWakingStage export missing");
  const isWakingStage = policy.isWakingStage as (ev: unknown) => boolean;

  assert.equal(isWakingStage({ type: "stage", state: "waking", stage: "berth_waking" }), true);
  assert.equal(isWakingStage({ type: "stage", stage: "berth_waking" }), true);
  assert.equal(isWakingStage({ type: "stage", state: "waking" }), true);

  assert.equal(isWakingStage({ type: "stage", stage: "loading_weights" }), false);
  assert.equal(isWakingStage({ type: "stage", state: "loading", stage: "loading_weights" }), false);
  assert.equal(isWakingStage({ type: "segment", stage: "berth_waking", state: "waking" }), false);
  assert.equal(isWakingStage(null), false);
  assert.equal(isWakingStage(undefined), false);
});

test("errors-lite: MANAGER_WAKE_FAILED has zh/en copy and matches MANAGER_OFFLINE title", () => {
  const zh = resolvePageError("MANAGER_WAKE_FAILED", "zh-CN");
  const en = resolvePageError("MANAGER_WAKE_FAILED", "en");
  assert.equal(
    zh.message,
    "Berth 未能启动 mistral，请在 Berth 的 mistral 插件页查看日志后重试。",
  );
  assert.equal(
    en.message,
    "Berth could not start mistral. Check the mistral plugin page in Berth, then retry.",
  );
  assert.equal(
    shortErrorTitle("MANAGER_WAKE_FAILED", "zh-CN"),
    shortErrorTitle("MANAGER_OFFLINE", "zh-CN"),
  );
  assert.equal(
    shortErrorTitle("MANAGER_WAKE_FAILED", "en"),
    shortErrorTitle("MANAGER_OFFLINE", "en"),
  );
});
