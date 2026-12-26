import assert from "node:assert/strict";
import test from "node:test";
import { aggregateCacheScopes, buildCacheClearTarget } from "../src/cache-view";
import type { ChannelView, RouteHealth } from "../src/llm-types";
import { resolveOverviewHeaderState } from "../src/overview-view";

function makeChannel(overrides: Partial<ChannelView> = {}): ChannelView {
  return {
    id: "ch_oai",
    label: "OpenAI",
    kind: "llm",
    protocol: "openai_chat",
    base_url: "https://api.openai.com",
    has_key: true,
    model: "gpt-4o-mini",
    enabled: true,
    params: { temperature: 0, max_tokens: 0, disable_thinking: true },
    ...overrides,
  };
}

test("w3b2 #1: buildCacheClearTarget 对单 scope 但有 route_id 时仍按 { route_id, model } 清理", () => {
  const ch = makeChannel({ id: "ch_1", label: "MyProxy", model: "gpt-4o-mini" });
  const rows = aggregateCacheScopes(
    [
      {
        scope: "ch_1:gpt-4o-mini-tv3",
        route_id: "ch_1",
        model: "gpt-4o-mini",
        entries: 12,
        bytes: 120,
        hits: 6,
        misses: 2,
      },
      {
        scope: "ch_1:default",
        route_id: "ch_1",
        entries: 4,
        bytes: 40,
        hits: 1,
        misses: 1,
      },
      {
        scope: "legacy:old.host",
        entries: 3,
        bytes: 30,
        hits: 1,
        misses: 1,
      },
    ],
    [ch],
    false,
  );

  const byScope = new Map(rows.map((r) => [r.scope, r]));
  const withModel = byScope.get("ch_1:gpt-4o-mini-tv3");
  const withoutModel = byScope.get("ch_1:default");
  const legacy = byScope.get("legacy:old.host");
  assert.ok(withModel);
  assert.ok(withoutModel);
  assert.ok(legacy);
  assert.equal(withModel.scopes.length, 1);
  assert.equal(withoutModel.scopes.length, 1);

  assert.deepEqual(buildCacheClearTarget(withModel), {
    route_id: "ch_1",
    model: "gpt-4o-mini",
  });
  assert.deepEqual(buildCacheClearTarget(withoutModel), {
    route_id: "ch_1",
  });
  assert.deepEqual(buildCacheClearTarget(legacy), {
    scope: "legacy:old.host",
  });
  assert.deepEqual(
    buildCacheClearTarget({
      route_id: "   ",
      model: "gpt-4o-mini",
      scope: "legacy:blank-route",
      scopes: ["legacy:blank-route"],
    }),
    { scope: "legacy:blank-route" },
  );
  assert.deepEqual(
    buildCacheClearTarget({
      route_id: "",
      model: "gpt-4o-mini",
      scope: "legacy:empty-route",
      scopes: ["legacy:empty-route"],
    }),
    { scope: "legacy:empty-route" },
  );
});
