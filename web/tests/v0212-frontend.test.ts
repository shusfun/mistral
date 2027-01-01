import assert from "node:assert/strict";
import test from "node:test";
import { ERROR_DICTIONARY, resolveError } from "@shared/design-system/errors";
import "../src/manager-errors";
import * as longTaskMod from "../src/long-task";
import * as opLabelsMod from "../src/operation-labels";

test("v0212 #4: operation toast detail, model refresh filter & parseHashRoute", () => {
  assert.equal(
    opLabelsMod.formatOperationToastMessage(
      { kind: "glossary_curate", detail: "AI 自动采纳 8 条、驳回杂词 3 条" },
      "zh-CN",
    ),
    "术语整理已完成：AI 自动采纳 8 条、驳回杂词 3 条。",
  );
  assert.equal(
    opLabelsMod.formatOperationToastMessage({ kind: "glossary_curate", detail: "术语整理已完成。" }, "zh-CN"),
    "术语整理已完成。",
  );
  assert.equal(
    opLabelsMod.formatOperationToastMessage({ kind: "install", asset_id: "HY-MT1.5.gguf" }, "zh-CN"),
    "下载与安装已完成：HY-MT1.5.gguf。",
  );

  assert.equal(opLabelsMod.isGlossaryCurateSkippedStep("no_active_auto"), true);
  assert.equal(opLabelsMod.isGlossaryCurateSkippedStep("no_pending"), true);
  assert.equal(opLabelsMod.isGlossaryCurateSkippedStep("ready"), false);

  assert.equal(longTaskMod.sanitizeRouteId("glossary"), "glossary");
  assert.equal(longTaskMod.sanitizeRouteId("#glossary"), "glossary");
  assert.deepEqual(longTaskMod.parseHashRoute("#glossary"), { route: "glossary", subPath: "" });
  assert.deepEqual(longTaskMod.parseHashRoute("#glossary/packs"), { route: "glossary", subPath: "packs" });
});

test("v0212 #5: new cloud error codes", () => {
  assert.ok(ERROR_DICTIONARY.cloud_timeout?.zh && ERROR_DICTIONARY.cloud_timeout?.en);
  assert.ok(ERROR_DICTIONARY.cloud_response_truncated?.zh && ERROR_DICTIONARY.cloud_response_truncated?.en);
  assert.equal(resolveError("cloud_timeout", "zh-CN").isKnown, true);
  assert.equal(resolveError("cloud_response_truncated", "en").isKnown, true);
});
