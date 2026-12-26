import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LEGACY_ROUTE_REDIRECTS,
  redirectLegacyHash,
} from "../src/routes";
import {
  parseHashRoute,
  resolveExchangeHash,
  routeForOperation,
  sanitizeRouteId,
} from "../src/long-task";

test("wc-routes: redirectLegacyHash 覆盖 5 个旧 id 并保留子路径与查询串", () => {
  assert.deepEqual(Object.keys(LEGACY_ROUTE_REDIRECTS).sort(), [
    "activity",
    "device",
    "instances",
    "models",
    "updates",
  ]);
  assert.equal(redirectLegacyHash("#instances"), "#local-models/instances");
  assert.equal(redirectLegacyHash("#instances/abc"), "#local-models/instances/abc");
  assert.equal(redirectLegacyHash("#models"), "#local-models/models");
  assert.equal(redirectLegacyHash("#models/qwen2.5"), "#local-models/models/qwen2.5");
  assert.equal(redirectLegacyHash("#device"), "#local-models/runtime");
  assert.equal(redirectLegacyHash("#activity"), "#tasks");
  assert.equal(redirectLegacyHash("#updates"), "#settings");
  assert.equal(redirectLegacyHash("#updates?tab=1"), "#settings?tab=1");
});

test("wc-routes: 新 id 与非旧 hash 一律返回 null", () => {
  for (const id of [
    "overview",
    "translate",
    "channels",
    "local-models",
    "glossary",
    "connection",
    "cache",
    "tasks",
    "settings",
  ]) {
    assert.equal(redirectLegacyHash(`#${id}`), null, `${id} should not redirect`);
    assert.equal(redirectLegacyHash(`#${id}/sub`), null, `${id}/sub should not redirect`);
  }
  assert.equal(redirectLegacyHash(""), null);
  assert.equal(redirectLegacyHash("#exchange=c&ui=x"), null);
  assert.equal(redirectLegacyHash("#unknown"), null);
});

test("wc-routes: sanitizeRouteId 只认新 id，拒绝全部 5 个旧 id", () => {
  for (const legacy of ["instances", "models", "device", "activity", "updates"]) {
    assert.equal(sanitizeRouteId(legacy), null, `legacy ${legacy} must be rejected`);
    assert.equal(sanitizeRouteId(`#${legacy}`), null, `#${legacy} must be rejected`);
  }
  for (const id of [
    "overview",
    "translate",
    "channels",
    "local-models",
    "glossary",
    "connection",
    "cache",
    "tasks",
    "settings",
  ]) {
    assert.equal(sanitizeRouteId(id), id);
  }
  assert.deepEqual(parseHashRoute("#local-models/instances/abc"), {
    route: "local-models",
    subPath: "instances/abc",
  });
  assert.deepEqual(parseHashRoute("#instances"), {
    route: "overview",
    subPath: "",
  });
});

test("wc-routes: resolveExchangeHash 与 routeForOperation 对齐新契约", () => {
  assert.deepEqual(resolveExchangeHash("#exchange=c&ui=x"), {
    code: "c",
    nextHash: "#local-models/instances/x",
  });
  assert.deepEqual(resolveExchangeHash("#exchange=c&route=settings"), {
    code: "c",
    nextHash: "#settings",
  });
  assert.deepEqual(resolveExchangeHash("#exchange=c&route=updates"), {
    code: "c",
    nextHash: "#overview",
  });

  assert.equal(routeForOperation({ kind: "update" }), "settings");
  assert.equal(routeForOperation({ kind: "install" }), "local-models");
  assert.equal(routeForOperation({ kind: "import" }), "local-models");
  assert.equal(routeForOperation({ kind: "prepare" }), "local-models");
  assert.equal(routeForOperation({ kind: "start" }), "local-models");
  assert.equal(routeForOperation({ kind: "stop" }), "local-models");
  assert.equal(routeForOperation({ kind: "restart" }), "local-models");
  assert.equal(routeForOperation({ kind: "ocr_install", source: "translate" }), "translate");
  assert.equal(routeForOperation({ kind: "ocr_install", source: "settings" }), "settings");
  assert.equal(routeForOperation({ kind: "ocr_install" }), "settings");
  assert.equal(routeForOperation({ kind: "glossary_curate" }), "glossary");
  assert.equal(routeForOperation({ kind: "fallback_cpu" }), "overview");
});
