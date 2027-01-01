import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseHashRoute,
  routeForOperation,
  sanitizeRouteId,
} from "../src/long-task";

test("wc-routes: sanitizeRouteId 只认保留的 3 个路由，拒绝旧 id 与已迁出管理页", () => {
  for (const legacy of ["instances", "models", "device", "activity", "updates", "overview", "channels", "connection", "cache", "tasks", "settings"]) {
    assert.equal(sanitizeRouteId(legacy), null, `legacy/removed ${legacy} must be rejected`);
    assert.equal(sanitizeRouteId(`#${legacy}`), null, `#${legacy} must be rejected`);
  }
  for (const id of ["translate", "local-models", "glossary"]) {
    assert.equal(sanitizeRouteId(id), id);
  }
  assert.deepEqual(parseHashRoute("#local-models/instances/abc"), {
    route: "local-models",
    subPath: "instances/abc",
  });
  assert.deepEqual(parseHashRoute("#instances"), {
    route: "translate",
    subPath: "",
  });
});

test("wc-routes: routeForOperation 对齐保留路由", () => {
  assert.equal(routeForOperation({ kind: "install" }), "local-models");
  assert.equal(routeForOperation({ kind: "import" }), "local-models");
  assert.equal(routeForOperation({ kind: "prepare" }), "local-models");
  assert.equal(routeForOperation({ kind: "start" }), "local-models");
  assert.equal(routeForOperation({ kind: "stop" }), "local-models");
  assert.equal(routeForOperation({ kind: "restart" }), "local-models");
  assert.equal(routeForOperation({ kind: "ocr_install", source: "translate" }), "translate");
  assert.equal(routeForOperation({ kind: "ocr_install" }), "translate");
  assert.equal(routeForOperation({ kind: "glossary_curate" }), "glossary");
  assert.equal(routeForOperation({ kind: "fallback_cpu" }), "local-models");
});
