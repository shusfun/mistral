import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeRoutes,
  pollManagerPairing,
  sanitizeManagerRoute,
  showManagerDesktopOrWeb,
} from "../src/manager-client";
import {
  createPairingCancelTracker,
  createStreamGate,
  executeManagerCall,
} from "../src/manager-gateway";

test("E-06: pollManagerPairing parses api_version and expires_at, supports AbortSignal", async () => {
  let receivedSignal: AbortSignal | undefined;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    receivedSignal = init?.signal ?? undefined;
    return new Response(
      JSON.stringify({
        status: "approved",
        token: "tok-1",
        extension_version: "0.2.2",
        api_version: 1,
        expires_at: "2026-12-23T12:00:00Z",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const ac = new AbortController();
  const polled = await pollManagerPairing(
    "http://127.0.0.1:19852",
    "req-1",
    fetchImpl,
    ac.signal,
  );
  assert.equal(polled.status, "approved");
  assert.equal(polled.apiVersion, 1);
  assert.equal(polled.expiresAt, "2026-12-23T12:00:00Z");
  assert.equal(receivedSignal, ac.signal);
});

test("E-06: pairing cancel tracker is bounded and marks cancelled requests", () => {
  const tracker = createPairingCancelTracker(2);
  tracker.cancel("r1");
  tracker.cancel("r2");
  assert.equal(tracker.isCancelled("r1"), true);
  assert.equal(tracker.isCancelled("r2"), true);
  tracker.cancel("r3");
  assert.equal(tracker.isCancelled("r1"), false, "oldest entry evicted");
  assert.equal(tracker.isCancelled("r3"), true);
  tracker.clear("r3");
  assert.equal(tracker.isCancelled("r3"), false);
});

test("E-08: executeManagerCall caps concurrent streams at 4, clears token on 401, and probes MANAGER_UPDATING", async () => {
  const gate = createStreamGate(4);
  let active = 0;
  let maxObserved = 0;
  const releases: (() => void)[] = [];

  const tasks = Array.from({ length: 6 }, () =>
    executeManagerCall({
      gate,
      stream: { foreground: true, signal: new AbortController().signal },
      onUnpaired: async () => {},
      probeUpdating: async () => false,
      execute: async () => {
        active++;
        maxObserved = Math.max(maxObserved, active);
        await new Promise<void>((resolve) => releases.push(resolve));
        active--;
      },
    }),
  );

  // Give microtasks a tick to acquire slots
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(maxObserved, 4);
  assert.equal(gate.activeCount, 4);
  assert.equal(gate.waiterCount, 2);

  while (releases.length || active > 0) {
    releases.shift()?.();
    await new Promise((r) => setTimeout(r, 2));
  }
  await Promise.all(tasks);
  assert.equal(gate.activeCount, 0);

  // 401 / MANAGER_UNPAIRED triggers token cleanup
  let cleared = false;
  await assert.rejects(
    executeManagerCall({
      gate,
      onUnpaired: async () => {
        cleared = true;
      },
      probeUpdating: async () => false,
      execute: async () => {
        throw new Error("MANAGER_UNPAIRED");
      },
    }),
    /MANAGER_UNPAIRED/,
  );
  assert.equal(cleared, true);

  // MANAGER_OFFLINE upgrades to MANAGER_UPDATING when probe says updating
  await assert.rejects(
    executeManagerCall({
      gate,
      onUnpaired: async () => {},
      probeUpdating: async () => true,
      execute: async () => {
        throw new Error("MANAGER_OFFLINE");
      },
    }),
    /MANAGER_UPDATING/,
  );
});

test("C3: normalizeRoutes preserves half_open, cooldown until, and disabled last_error", () => {
  const routes = normalizeRoutes([
    { id: "r1", label: "A", kind: "llm", model: "m1", state: "half_open", until: "should-drop" },
    { id: "r2", label: "B", kind: "llm", model: "m2", state: "cooldown", until: "2026-12-23T10:00:00Z" },
    {
      id: "r3",
      label: "C",
      kind: "deepl",
      model: "",
      state: "disabled",
      last_error: "deepl_key_required",
      last_error_detail: "missing key",
    },
  ]);
  assert.equal(routes[0].state, "half_open");
  assert.equal(routes[0].until, undefined, "until only allowed on cooldown");
  assert.equal(routes[1].until, "2026-12-23T10:00:00Z");
  assert.equal(routes[2].last_error, "deepl_key_required");
  assert.equal(routes[2].last_error_detail, "missing key");
});

test("C7: showManagerDesktopOrWeb returns plugin_managed_ui when paired and validates allowed fallback routes", async () => {
  assert.equal(sanitizeManagerRoute("#translate"), "translate");
  assert.equal(sanitizeManagerRoute("local-models"), "local-models");
  assert.equal(sanitizeManagerRoute("glossary"), "glossary");
  assert.equal(sanitizeManagerRoute("channels"), "");
  assert.equal(sanitizeManagerRoute("nonexistent"), "");

  let requestedUrls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    requestedUrls.push(String(url));
    if (String(url).endsWith("/healthz")) {
      return new Response(
        JSON.stringify({ ok: true, service: "mistral", version: "0.2.2" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;

  const res = await showManagerDesktopOrWeb(
    "http://127.0.0.1:19852",
    "tok",
    "translate",
    fetchImpl,
  );
  assert.equal(res.ok, false);
  assert.equal(res.opened, "none");
  assert.equal(res.reachable, true);
  assert.equal(res.errorCode, "plugin_managed_ui");
  assert.deepEqual(requestedUrls, ["http://127.0.0.1:19852/healthz"]);
});
