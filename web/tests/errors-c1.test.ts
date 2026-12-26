import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveError } from "@shared/design-system/errors";
import "../src/manager-errors";

const C1_CODES = [
  "cloud_key_required",
  "cloud_auth_rejected",
  "deepl_key_required",
  "deepl_auth_rejected",
  "route_unavailable",
  "no_available_route",
  "translation_failed",
  "deployment_unknown",
  "engine_exited",
  "engine_inference_failed",
  "runtime_stopped",
  "runtime_cooldown",
  "local_route_disabled",
  "deepl_unsupported_lang",
  "channel_not_found",
  "translation_input_empty",
  "translation_too_many_segments",
  "translation_segment_too_long",
  "translation_total_too_long",
  "invalid_stream_id",
  "invalid_translation",
  "pairing_not_found",
  "invalid_params",
];

test("C1 全部错误码均有专属中英文文案，不落到兜底句", () => {
  const fallbackZh = resolveError("definitely_unknown_code_xyz", "zh-CN").message;
  const fallbackEn = resolveError("definitely_unknown_code_xyz", "en").message;
  for (const code of C1_CODES) {
    const zh = resolveError(code, "zh-CN");
    const en = resolveError(code, "en");
    assert.equal(zh.isKnown, true, `中文缺少错误码: ${code}`);
    assert.equal(en.isKnown, true, `英文缺少错误码: ${code}`);
    assert.notEqual(zh.message, fallbackZh, `中文落入兜底: ${code}`);
    assert.notEqual(en.message, fallbackEn, `英文落入兜底: ${code}`);
  }
});

test("http_NNN 小写动态状态码按 ^http_(\\d{3})$ 翻译", () => {
  for (const [code, expected] of [
    ["http_401", "401"],
    ["http_403", "403"],
    ["http_404", "404"],
    ["http_429", "429"],
    ["http_502", "502"],
  ] as const) {
    const zh = resolveError(code, "zh-CN");
    const en = resolveError(code, "en");
    assert.equal(zh.isKnown, true, `${code} 应被识别`);
    assert.equal(en.isKnown, true, `${code} en 应被识别`);
    assert.ok(zh.message.includes(expected), `${code} 中文应含 ${expected}: ${zh.message}`);
    assert.ok(en.message.includes(expected), `${code} 英文应含 ${expected}: ${en.message}`);
  }
  assert.equal(resolveError("http_401", "zh-CN").isAuthError, true);
  assert.equal(resolveError("http_403", "zh-CN").isAuthError, true);
});

test("兜底文案与常见错误码不再引用「可展开下方详情」或旧按钮/旧页面名", () => {
  const fallbackZh = resolveError("definitely_unknown_code_xyz", "zh-CN").message;
  const fallbackEn = resolveError("definitely_unknown_code_xyz", "en").message;
  assert.ok(!fallbackZh.includes("可展开"), `兜底中文不应提展开: ${fallbackZh}`);
  assert.ok(!fallbackEn.toLowerCase().includes("expand"), `兜底英文不应提 expand: ${fallbackEn}`);

  const opZh = resolveError("operation_failed", "zh-CN").message;
  assert.ok(!opZh.includes("可展开"), `operation_failed 不应提展开: ${opZh}`);

  const installZh = resolveError("install_engine_and_model_first", "zh-CN").message;
  assert.ok(!installZh.includes("部署并启动"), `不应再提旧按钮名部署并启动: ${installZh}`);
  assert.ok(!installZh.includes("“模型”页"), `不应再提旧页面名“模型”页: ${installZh}`);

  const keyZh = resolveError("cloud_key_required", "zh-CN").message;
  assert.ok(!keyZh.includes("在设置中"), `cloud_key_required 不应再说在设置中: ${keyZh}`);
  assert.ok(keyZh.includes("渠道"), `cloud_key_required 应指向渠道页: ${keyZh}`);
});
