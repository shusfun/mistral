import assert from "node:assert/strict";
import test from "node:test";
import {
  extractTokenSlices,
  mapTranslationByTokens,
  validTranslation,
} from "../src/types";

test("validTranslation accepts reordered placeholders with matching multiset", () => {
  assert.equal(validTranslation("{first} of {second}", "{second}の{first}"), true);
  assert.equal(validTranslation("{{a}} and {{b}}", "{{b}} と {{a}}"), true);
  assert.equal(validTranslation("Total %d for %s", "%s 的总计为 %d"), true);
  assert.equal(validTranslation("${x}:${y}", "${y}=${x}"), true);
  assert.equal(
    validTranslation("__QY0__Click __QY1__here", "__QY1__这里__QY0__点击"),
    true,
  );
  assert.equal(
    validTranslation(
      "Visit https://example.com/a then https://example.com/b",
      "先看 https://example.com/b 再看 https://example.com/a",
    ),
    true,
  );
  // Duplicate placeholders with same multiplicity in a different sequence.
  assert.equal(
    validTranslation("{a} then {b} then {a}", "{b}、{a}、{a}"),
    true,
  );
});

test("validTranslation rejects missing, extra, renamed, or invalid translations", () => {
  // Missing placeholder
  assert.equal(validTranslation("{first} of {second}", "{first}"), false);
  // Extra placeholder
  assert.equal(
    validTranslation("{first} of {second}", "{first} {second} {third}"),
    false,
  );
  // Wrong multiplicity
  assert.equal(
    validTranslation("{first} of {second}", "{first} of {first}"),
    false,
  );
  // Renamed placeholder
  assert.equal(validTranslation("{first} of {second}", "{one} of {second}"), false);
  // Empty / blank / non-string / excessively long
  assert.equal(validTranslation("hello", ""), false);
  assert.equal(validTranslation("hello", "   "), false);
  assert.equal(validTranslation("hello", null), false);
  assert.equal(validTranslation("hello", "a".repeat(4000)), false);
});

test("mapTranslationByTokens and extractTokenSlices map reordered __QY tokens by name", () => {
  const tokens = ["__QY0__", "__QY1__", "__QY2__"];
  const value = "__QY0__请点击__QY2__查看文档，入口在__QY1__这里";

  const entries = extractTokenSlices(tokens, value);
  assert.deepEqual(entries, [
    { token: "__QY0__", text: "请点击" },
    { token: "__QY2__", text: "查看文档，入口在" },
    { token: "__QY1__", text: "这里" },
  ]);

  const byToken = mapTranslationByTokens(tokens, value);
  assert.ok(byToken);
  assert.equal(byToken.get("__QY0__"), "请点击");
  assert.equal(byToken.get("__QY1__"), "这里");
  assert.equal(byToken.get("__QY2__"), "查看文档，入口在");

  // Single non-tokenized text node
  const single = mapTranslationByTokens([""], "{second}の{first}");
  assert.ok(single);
  assert.equal(single.get(""), "{second}の{first}");

  // Missing, extra, duplicate, or renamed __QY tokens are rejected
  assert.equal(mapTranslationByTokens(tokens, "__QY0__a__QY1__b"), null);
  assert.equal(
    mapTranslationByTokens(tokens, "__QY0__a__QY1__b__QY2__c__QY3__d"),
    null,
  );
  assert.equal(
    mapTranslationByTokens(tokens, "__QY0__a__QY0__b__QY2__c"),
    null,
  );
  assert.equal(
    mapTranslationByTokens(tokens, "__QY0__a__QY1__b__QY9__c"),
    null,
  );
});
