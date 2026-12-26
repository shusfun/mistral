import { test } from "node:test";
import assert from "node:assert/strict";
import { showManagerDesktopOrWeb } from "../src/manager-client";
import {
  buildTempNeverSiteFeedback,
  classifyActivationError,
  isInjectablePageUrl,
  shouldAllowNeverSiteTranslate,
} from "../src/action-feedback";
import {
  classifyPairingPollError,
  computeCooldownSeconds,
  formatRouteReason,
  formatRoutingLabel,
  isPermanentPairingError,
} from "../src/options-app/format-labels";
import { shortErrorTitle } from "../src/inpage/errors-lite";

function healthOk() {
  return new Response(
    JSON.stringify({ ok: true, service: "mistral", version: "0.2.3" }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("D1: showManagerDesktopOrWeb returns window when manager opens desktop window", async () => {
  const fetchImpl = (async (url: string | URL | Request) => {
    if (String(url).endsWith("/healthz")) return healthOk();
    return new Response(JSON.stringify({ ok: true, opened: "window" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const res = await showManagerDesktopOrWeb(
    "http://127.0.0.1:19888",
    "tok",
    "channels",
    fetchImpl,
  );
  assert.equal(res.ok, true);
  assert.equal(res.opened, "window");
  assert.equal(res.reachable, true);
});

test("D1: showManagerDesktopOrWeb returns browser when manager falls back to system browser", async () => {
  const fetchImpl = (async (url: string | URL | Request) => {
    if (String(url).endsWith("/healthz")) return healthOk();
    return new Response(JSON.stringify({ ok: true, opened: "browser" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const res = await showManagerDesktopOrWeb(
    "http://127.0.0.1:19888",
    "tok",
    "cache",
    fetchImpl,
  );
  assert.equal(res.ok, true);
  assert.equal(res.opened, "browser");
  assert.equal(res.reachable, true);
});

test("D1: showManagerDesktopOrWeb surfaces 503 manager_window_unavailable without silent success", async () => {
  const fetchImpl = (async (url: string | URL | Request) => {
    if (String(url).endsWith("/healthz")) return healthOk();
    return new Response(
      JSON.stringify({ error: { code: "manager_window_unavailable" } }),
      { status: 503, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const res = await showManagerDesktopOrWeb(
    "http://127.0.0.1:19888",
    "tok",
    "channels",
    fetchImpl,
  );
  assert.equal(res.ok, false);
  assert.equal(res.opened, "none");
  assert.equal(res.reachable, true);
  assert.equal(res.errorCode, "manager_window_unavailable");
});

test("D1: showManagerDesktopOrWeb returns MANAGER_OFFLINE when unreachable", async () => {
  const fetchImpl = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;

  const res = await showManagerDesktopOrWeb(
    "http://127.0.0.1:19888",
    "tok",
    "channels",
    fetchImpl,
  );
  assert.equal(res.ok, false);
  assert.equal(res.opened, "none");
  assert.equal(res.reachable, false);
  assert.equal(res.errorCode, "MANAGER_OFFLINE");
});

test("V2-F4: pairing poll stops immediately on permanent errors", () => {
  assert.equal(isPermanentPairingError("pairing_not_found"), true);
  assert.equal(isPermanentPairingError("origin_rejected"), true);
  assert.equal(isPermanentPairingError("invalid_params"), true);
  assert.equal(isPermanentPairingError("TIMEOUT"), false);
  assert.equal(isPermanentPairingError("NETWORK_OR_RESPONSE_ERROR"), false);
  assert.equal(isPermanentPairingError(""), false);
  assert.equal(isPermanentPairingError(null), false);

  assert.deepEqual(
    classifyPairingPollError(new Error("pairing_not_found")),
    { stop: true, outcome: "expired", code: "pairing_not_found" },
  );
  assert.deepEqual(
    classifyPairingPollError(new Error("origin_rejected")),
    { stop: true, outcome: "failed", code: "origin_rejected" },
  );
  assert.deepEqual(
    classifyPairingPollError(new Error("invalid_params")),
    { stop: true, outcome: "failed", code: "invalid_params" },
  );
  assert.deepEqual(
    classifyPairingPollError(new Error("TIMEOUT")),
    { stop: false, code: "TIMEOUT" },
  );
});

test("V2-F4: shortcut/context-menu failure feedback classifies restricted pages and never-site override", () => {
  assert.equal(isInjectablePageUrl("chrome://extensions"), false);
  assert.equal(isInjectablePageUrl("edge://settings"), false);
  assert.equal(
    isInjectablePageUrl("https://chromewebstore.google.com/detail/abc"),
    false,
  );
  assert.equal(isInjectablePageUrl("about:blank"), false);
  assert.equal(isInjectablePageUrl(""), false);
  assert.equal(isInjectablePageUrl(null), false);
  assert.equal(isInjectablePageUrl("https://example.com/article"), true);
  assert.equal(isInjectablePageUrl("file:///tmp/test.html"), true);

  const restricted = classifyActivationError(
    new Error("Cannot access a chrome:// URL"),
    "chrome://extensions",
  );
  assert.equal(restricted.code, "PAGE_RESTRICTED");
  assert.equal(restricted.badgeText, "!");
  assert.match(restricted.zhTitle, /不允许扩展运行/);

  const noReceiver = classifyActivationError(
    new Error("Could not establish connection. Receiving end does not exist."),
    "https://example.com",
  );
  assert.equal(noReceiver.code, "PAGE_MESSAGE_FAILED");
  assert.match(noReceiver.zhTitle, /无法连接当前页面/);

  const fileDenied = classifyActivationError(
    new Error("FILE_ACCESS_REQUIRED"),
    "file:///tmp/test.html",
  );
  assert.equal(fileDenied.code, "FILE_ACCESS_REQUIRED");
  assert.match(fileDenied.zhTitle, /允许访问文件网址/);

  assert.equal(shouldAllowNeverSiteTranslate(undefined), false);
  assert.equal(shouldAllowNeverSiteTranslate({ userInitiated: false }), false);
  assert.equal(shouldAllowNeverSiteTranslate({ userInitiated: true }), true);

  const tempFb = buildTempNeverSiteFeedback();
  assert.equal(tempFb.badgeText, "临时");
  assert.match(tempFb.zhTitle, /临时翻译/);
});

test("V2-F4: route labels align with manager and format cooldown/dictionary reasons", () => {
  assert.equal(formatRoutingLabel("local-first", "zh-CN"), "按路由表");
  assert.equal(formatRoutingLabel("local-only", "zh-CN"), "仅本地");
  assert.equal(formatRoutingLabel("cloud-only", "zh-CN"), "仅云端");
  assert.equal(formatRoutingLabel("local-first", "en"), "Route order");

  const now = Date.parse("2026-12-24T12:00:00Z");
  assert.equal(computeCooldownSeconds("2026-12-24T12:00:15Z", now), 15);
  assert.equal(computeCooldownSeconds("2026-12-24T11:59:50Z", now), 0);
  assert.equal(computeCooldownSeconds("bad-date", now), null);

  const cooling = formatRouteReason(
    {
      state: "cooldown",
      until: "2026-12-24T12:00:18Z",
      last_error: "cloud_rate_limited",
    },
    "zh-CN",
    now,
  );
  assert.match(cooling.text, /剩余 18 秒/);
  assert.doesNotMatch(cooling.tooltip, /cloud_rate_limited/);

  const halfOpen = formatRouteReason(
    { state: "half_open", last_error: "TIMEOUT" },
    "zh-CN",
    now,
  );
  assert.match(halfOpen.text, /等待重试/);
  assert.doesNotMatch(halfOpen.tooltip, /TIMEOUT/);

  const disabled = formatRouteReason(
    { state: "disabled", last_error: "deepl_key_required" },
    "zh-CN",
    now,
  );
  assert.match(disabled.text, /DeepL/);
  assert.doesNotMatch(disabled.tooltip, /deepl_key_required/);
});

test("V2-F4: shortErrorTitle returns compact header text for progress capsule", () => {
  const keyTitle = shortErrorTitle("cloud_key_required", "zh-CN");
  assert.ok(keyTitle.length <= 10, `expected short title, got: ${keyTitle}`);
  assert.match(keyTitle, /Key/);
  assert.equal(shortErrorTitle("TIMEOUT", "zh-CN"), "请求超时");
  assert.equal(shortErrorTitle("manager_window_unavailable", "en"), "Cannot open mistral");
});
