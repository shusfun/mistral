import assert from "node:assert/strict";
import { describe, it } from "node:test";
import sharedRules from "@shared/translation-rules.json";
import { formatPreviewLangDirection } from "../src/pages/image-preview/lang-direction";

const zhLabel = (code: string) =>
  sharedRules.targetLanguages.find((item) => item.code === code)?.zhLabel ?? code;
const enLabel = (code: string) =>
  sharedRules.targetLanguages.find((item) => item.code === code)?.enLabel ?? code;

describe("WE1-R4: formatPreviewLangDirection", () => {
  it("formats known source and target languages using translation-rules.json labels", () => {
    assert.equal(
      formatPreviewLangDirection("en", "zh-CN", "zh-CN"),
      `${zhLabel("en")} → ${zhLabel("zh-CN")}`,
    );
    assert.equal(
      formatPreviewLangDirection("en", "zh-CN", "en"),
      `${enLabel("en")} → ${enLabel("zh-CN")}`,
    );
    assert.equal(
      formatPreviewLangDirection("ja", "zh-TW", "zh-CN"),
      `${zhLabel("ja")} → ${zhLabel("zh-TW")}`,
    );
  });

  it("shows only target language when source is missing or auto", () => {
    assert.equal(
      formatPreviewLangDirection(undefined, "zh-CN", "en"),
      `→ ${enLabel("zh-CN")}`,
    );
    assert.equal(
      formatPreviewLangDirection(null, "zh-CN", "zh-CN"),
      `→ ${zhLabel("zh-CN")}`,
    );
    assert.equal(
      formatPreviewLangDirection("", "zh-CN", "zh-CN"),
      `→ ${zhLabel("zh-CN")}`,
    );
    assert.equal(
      formatPreviewLangDirection("auto", "zh-CN", "en"),
      `→ ${enLabel("zh-CN")}`,
    );
    assert.equal(
      formatPreviewLangDirection("*", "zh-CN", "zh-CN"),
      `→ ${zhLabel("zh-CN")}`,
    );
  });

  it("returns empty string when both source and target are missing", () => {
    assert.equal(formatPreviewLangDirection(undefined, undefined, "zh-CN"), "");
    assert.equal(formatPreviewLangDirection("", "", "en"), "");
    assert.equal(formatPreviewLangDirection("auto", null, "zh-CN"), "");
  });

  it("falls back to raw code for unknown language codes", () => {
    assert.equal(
      formatPreviewLangDirection("xx", "zh-CN", "zh-CN"),
      `xx → ${zhLabel("zh-CN")}`,
    );
    assert.equal(
      formatPreviewLangDirection("en", "xx", "en"),
      `${enLabel("en")} → xx`,
    );
    assert.equal(formatPreviewLangDirection("xx", "yy", "zh-CN"), "xx → yy");
  });

  it("matches case-insensitively and by primary subtag without colliding zh variants", () => {
    assert.equal(
      formatPreviewLangDirection("EN", "zh-cn", "en"),
      `${enLabel("en")} → ${enLabel("zh-CN")}`,
    );
    assert.equal(
      formatPreviewLangDirection("en-US", "ja-JP", "en"),
      `${enLabel("en")} → ${enLabel("ja")}`,
    );
    assert.equal(
      formatPreviewLangDirection("zh-HK", "en", "en"),
      `zh-HK → ${enLabel("en")}`,
    );
  });

  it("handles source present without target", () => {
    assert.equal(
      formatPreviewLangDirection("en", undefined, "zh-CN"),
      `${zhLabel("en")} →`,
    );
  });
});
