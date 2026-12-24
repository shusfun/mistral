import "./test-sandbox.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFrontendLineRatchet, countLines, parseBaseline } from "./check-line-ratchet.mjs";

test("parseBaseline accepts valid entries and rejects invalid ones", () => {
  const parsed = parseBaseline("605\textension/src/a.ts\r\n580\tweb/src/b.tsx\n\n");
  assert.equal(parsed.get("extension/src/a.ts"), 605);
  assert.equal(parsed.get("web/src/b.tsx"), 580);
  assert.equal(parsed.size, 2);

  for (const bad of [
    "badline",
    "0\tweb/src/a.ts",
    "-2\tweb/src/a.ts",
    "NaN\tweb/src/a.ts",
    "600\tweb\\src\\a.ts",
    "600\t/web/src/a.ts",
    "600\t../a.ts",
    "600\tweb/src/a.ts\n601\tweb/src/a.ts",
  ]) {
    assert.throws(() => parseBaseline(bad), `expected failure for ${JSON.stringify(bad)}`);
  }
});

test("checkFrontendLineRatchet enforces hard limit, baseline growth, shrink, and scope", () => {
  assert.equal(countLines("a\nb\n"), 3);
  assert.equal(countLines("a\r\nb"), 2);

  const actual = new Map([
    ["web/src/ok.ts", 550],
    ["web/src/same.ts", 620],
    ["web/src/grew.ts", 621],
    ["web/src/shrank.ts", 590],
    ["web/src/dropped.ts", 550],
    ["web/src/new_over_550.ts", 560],
    ["web/src/new_over_600.ts", 610],
  ]);
  const baseline = new Map([
    ["web/src/same.ts", 620],
    ["web/src/grew.ts", 620],
    ["web/src/shrank.ts", 600],
    ["web/src/dropped.ts", 560],
    ["web/src/deleted.ts", 570],
    ["extension/src/other.ts", 700],
    ["internal/app/app.go", 600],
  ]);

  const violations = checkFrontendLineRatchet(actual, baseline, ["web/src"]);
  assert.equal(violations.length, 6, violations.join("\n"));
  assert.match(violations[0], /deleted\.ts.*deleted/);
  assert.match(violations[1], /dropped\.ts.*remove/);
  assert.match(violations[2], /grew\.ts.*only shrink/);
  assert.match(violations[3], /new_over_550\.ts.*not in baseline/);
  assert.match(violations[4], /new_over_600\.ts.*hard limit 600/);
  assert.match(violations[5], /shrank\.ts.*tighten/);
});
