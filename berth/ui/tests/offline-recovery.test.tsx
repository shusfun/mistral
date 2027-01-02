import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CapabilityClient, CapabilitySidecarEvent, InvokeOptions } from "@berth/ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TabId } from "../src/types";
import { MistralWorkbench } from "../src/views/MistralWorkbench";

afterEach(() => {
  cleanup();
});

const FORBIDDEN_OFFLINE_METHODS = [
  "mistral.capabilities",
  "mistral.channels.list",
  "mistral.models.list",
  "mistral.catalog.get",
  "mistral.devices",
  "mistral.glossary.list",
  "mistral.packs.list",
  "mistral.revisions.list",
  "mistral.clients.list",
  "mistral.clients.events",
  "mistral.clients.policy.get",
  "mistral.cache.stats",
] as const;

const ONLINE_EXPECTED_BY_TAB: ReadonlyArray<{ tab: TabId; methods: readonly string[] }> = [
  { tab: "translate", methods: ["mistral.capabilities"] },
  { tab: "channels", methods: ["mistral.channels.list"] },
  { tab: "local-models", methods: ["mistral.models.list", "mistral.catalog.get", "mistral.devices"] },
  { tab: "glossary", methods: ["mistral.glossary.list", "mistral.packs.list", "mistral.revisions.list"] },
  { tab: "connection", methods: ["mistral.clients.list", "mistral.clients.events", "mistral.clients.policy.get"] },
  { tab: "cache", methods: ["mistral.cache.stats"] },
];

function createOnlineStatus() {
  return {
    version: "v0.2.15",
    platform: "windows",
    selected_backend: "cuda",
    endpoint: "http://127.0.0.1:19820",
    status: { state: "ready", backend: "cuda", model: "qwen", revision: "1", updated_at: "", active: 0, requests: 1 },
    settings: {
      theme: "system",
      language: "",
      backend: "auto",
      model: "qwen",
      auto_start: false,
      idle_minutes: 10,
      engine: "llama",
      default_target_lang: "zh-CN",
      cache_budget_bytes: 512 * 1024 * 1024,
      cache_fallback_any: false,
    },
    temp_storage: { total_bytes: 0 },
    ocr: { installed: true, running: false, state: "idle", download_bytes: 0, disk_bytes: 0, engine: "rapidocr", license: "Apache-2.0" },
    operations: [],
    deployments: [],
    glossary: { pending: 0 },
  };
}

const emptyLive = {
  stats_version: 1,
  primary_route: { id: "local", kind: "local", label: "Local", model: "qwen" },
  route_health: {},
  window_1m: { segments: 0, requests: 0, successes: 0, failures: 0, cache_hits: 0, p50_ms: 0 },
  recent_segments: [],
  curate_running: false,
  inflight_unique: 0,
  store_cache: { lookups: 0, hits: 0 },
};

function createHarness() {
  let running = false;
  const listeners = new Set<(ev: CapabilitySidecarEvent) => void>();
  const handlers: Record<string, () => unknown> = {
    "mistral.status": () =>
      running
        ? {
            running: true,
            url: "http://127.0.0.1:19820",
            extension_dir: "C:/work/extension",
            status: createOnlineStatus(),
          }
        : { running: false },
    "mistral.live": () => emptyLive,
    "mistral.capabilities": () => ({ limits: { max_segments: 256, max_segment_chars: 8000, max_total_chars: 64000 } }),
    "mistral.channels.list": () => ({ channels: [], route_order: [], cold_start_fastlane: false, health: {} }),
    "mistral.models.list": () => ({ models: [], deployments: [] }),
    "mistral.catalog.get": () => ({ assets: [] }),
    "mistral.devices": () => ({ os: "windows", arch: "amd64", cpu: true, metal: false, cuda: true, cpu_cores: 8, memory: "32 GB", gpus: [] }),
    "mistral.glossary.list": () => ({
      target_lang: "zh-CN",
      entries: [],
      protected_terms: [],
      curate_config: {
        enabled: false,
        frequency: "daily",
        interval_hours: 24,
        schedule_mode: "idle",
        window_start: "00:00",
        window_end: "06:00",
        daily_call_limit: 5,
        auto_adopt_mode: "auto",
      },
      curate_models: [],
      batches: [],
    }),
    "mistral.packs.list": () => ({ packs: [] }),
    "mistral.revisions.list": () => ({ items: [] }),
    "mistral.clients.list": () => ({ clients: [] }),
    "mistral.clients.events": () => ({ events: [] }),
    "mistral.clients.policy.get": () => ({ idle_days: 90 }),
    "mistral.cache.stats": () => ({ used_bytes: 1024, budget_bytes: 512 * 1024 * 1024, scopes: [] }),
    "mistral.logs.get": () => ({ logs: "ready" }),
  };

  const invoke = vi.fn(async <TOutput = unknown>(method: string, _input?: Record<string, unknown>, _options?: InvokeOptions): Promise<TOutput> => {
    const fn = handlers[method];
    if (!fn) throw new Error(`unexpected method: ${method}`);
    return (await fn()) as TOutput;
  });

  const client: CapabilityClient = {
    invoke: invoke as CapabilityClient["invoke"],
    plan: vi.fn() as CapabilityClient["plan"],
    apply: vi.fn() as CapabilityClient["apply"],
    watch: vi.fn() as CapabilityClient["watch"],
    cancel: vi.fn(async () => {}),
    onEvent: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };

  return {
    client,
    invoke,
    setRunning: (next: boolean) => {
      running = next;
    },
    emitStatusOnline: () => {
      running = true;
      for (const listener of listeners) {
        listener({ topic: "service.status", data: createOnlineStatus() });
      }
    },
    calledMethods: () => invoke.mock.calls.map((call) => call[0] as string),
    clearCalls: () => invoke.mockClear(),
  };
}

function makeViewProps(activeSubTab: TabId, generation = 1) {
  return {
    instanceId: "inst-1",
    nodeId: "local",
    capability: "mistral",
    generation,
    viewId: "workbench",
    theme: "light" as const,
    locale: "zh-CN" as const,
    renderMode: "standard" as const,
    activeSubTab,
  };
}

async function flushEffects() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("MistralWorkbench offline guard and recovery", () => {
  it("makes zero data RPC calls across all 6 child views when sidecarStatus.running is false, with no error banner spam", async () => {
    const harness = createHarness();
    const { rerender } = render(<MistralWorkbench client={harness.client} viewProps={makeViewProps("translate", 1)} />);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Mistral 后台服务未运行或暂不可达");
    });

    for (const { tab } of ONLINE_EXPECTED_BY_TAB) {
      rerender(<MistralWorkbench client={harness.client} viewProps={makeViewProps(tab, 1)} />);
      await flushEffects();
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.queryByTestId("ext-banner")).toBeNull();
    }

    const called = harness.calledMethods();
    for (const method of FORBIDDEN_OFFLINE_METHODS) {
      expect(called, `expected ${method} not to be called while offline`).not.toContain(method);
    }
  });

  it("auto-loads each of the 6 child views as soon as sidecarStatus.running recovers from false to true", async () => {
    for (const { tab, methods } of ONLINE_EXPECTED_BY_TAB) {
      const harness = createHarness();
      const { rerender } = render(<MistralWorkbench client={harness.client} viewProps={makeViewProps(tab, 1)} />);

      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain("Mistral 后台服务未运行或暂不可达");
      });
      await flushEffects();

      for (const method of methods) {
        expect(harness.calledMethods(), `${tab} should not call ${method} while offline`).not.toContain(method);
      }

      harness.setRunning(true);
      rerender(<MistralWorkbench client={harness.client} viewProps={makeViewProps(tab, 2)} />);

      await waitFor(() => {
        for (const method of methods) {
          expect(harness.calledMethods(), `${tab} should auto-call ${method} after recovery`).toContain(method);
        }
      });

      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByTestId("ext-banner")).toBeNull();
      cleanup();
    }
  });

  it("also recovers TranslateView via real-time service.status event without changing generation", async () => {
    const harness = createHarness();
    render(<MistralWorkbench client={harness.client} viewProps={makeViewProps("translate", 1)} />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });
    expect(harness.calledMethods()).not.toContain("mistral.capabilities");

    act(() => {
      harness.emitStatusOnline();
    });

    await waitFor(() => {
      expect(harness.calledMethods()).toContain("mistral.capabilities");
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps TasksLogsView logs sub-tab silent while offline and auto-loads on recovery", async () => {
    const harness = createHarness();
    const { rerender } = render(<MistralWorkbench client={harness.client} viewProps={makeViewProps("tasks", 1)} />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("日志与诊断"));
    await flushEffects();
    expect(harness.calledMethods()).not.toContain("mistral.logs.get");
    expect(screen.queryByTestId("ext-banner")).toBeNull();

    harness.setRunning(true);
    rerender(<MistralWorkbench client={harness.client} viewProps={makeViewProps("tasks", 2)} />);

    await waitFor(() => {
      expect(harness.calledMethods()).toContain("mistral.logs.get");
    });
  });
});
