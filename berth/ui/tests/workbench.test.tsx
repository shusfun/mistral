import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CapabilityClient, SlotContribution, WorkspaceViewSpec } from "@berth/ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import extensionModule, { activate, buildDefaultSubTabs, sdkMajor } from "../src/index";
import { MistralWorkbench } from "../src/views/MistralWorkbench";

afterEach(() => {
  cleanup();
});

function createMockClient(handlers: Record<string, (input: unknown) => unknown>): CapabilityClient & { invoke: ReturnType<typeof vi.fn> } {
  const invoke = vi.fn(async <TOutput = unknown>(method: string, input?: Record<string, unknown>): Promise<TOutput> => {
    const fn = handlers[method];
    if (!fn) throw new Error(`unexpected method: ${method}`);
    return fn(input) as TOutput;
  });
  return {
    invoke: invoke as CapabilityClient["invoke"] & ReturnType<typeof vi.fn>,
    plan: vi.fn() as CapabilityClient["plan"],
    apply: vi.fn() as CapabilityClient["apply"],
    watch: vi.fn() as CapabilityClient["watch"],
  };
}

describe("Mistral Berth native plugin", () => {
  it("exports sdkMajor=1 and mounts workspace.view with 9 sidebar sub-tabs", () => {
    expect(sdkMajor).toBe(1);
    expect(extensionModule.sdkMajor).toBe(1);
    const tabs = buildDefaultSubTabs("zh-CN");
    expect(tabs.map((t) => t.id)).toEqual([
      "overview",
      "translate",
      "channels",
      "local-models",
      "glossary",
      "connection",
      "cache",
      "tasks",
      "settings",
    ]);

    const mount = vi.fn((_c: SlotContribution) => vi.fn());
    const client = createMockClient({});
    activate({
      instanceId: "inst-1",
      nodeId: "local",
      capability: "mistral",
      generation: 1,
      namespace: "mistral",
      theme: "dark",
      locale: "zh-CN",
      renderMode: "standard",
      signal: new AbortController().signal,
      client,
      slots: { mount },
    });
    expect(mount).toHaveBeenCalledTimes(1);
    const mounted = mount.mock.calls[0]?.[0] as WorkspaceViewSpec | undefined;
    expect(mounted).toBeDefined();
    expect(mounted?.slotKind).toBe("workspace.view");
    expect(mounted?.subnavLayout).toBe("sidebar");
    expect(mounted?.defaultTabs).toHaveLength(9);
  });

  it("renders overview, pending pairing approval, and syncs subtab badges", async () => {
    const onSyncSubTabs = vi.fn();
    const client = createMockClient({
      "mistral.status": () => ({
        running: true,
        url: "http://127.0.0.1:19820",
        extension_dir: "C:/work/extension",
        status: {
          version: "v0.2.14",
          platform: "windows",
          selected_backend: "cuda",
          endpoint: "http://127.0.0.1:19820",
          status: { state: "ready", backend: "cuda", model: "qwen", revision: "1", updated_at: "", active: 0, requests: 3 },
          settings: { theme: "system", language: "", backend: "auto", model: "qwen", auto_start: false, idle_minutes: 10, engine: "llama" },
          temp_storage: { total_bytes: 0 },
          ocr: { installed: false, running: false, state: "idle", download_bytes: 1024, disk_bytes: 0, engine: "rapidocr", license: "Apache-2.0", platform_capture: true },
          operations: [],
          deployments: [],
          glossary: { pending: 3 },
          extension: {
            directory: "C:/work/extension",
            bundle_version: "0.2.14",
            paired: true,
            connected_recent: true,
            grants: [{ id: "g1", online: true }],
            pending_pairings: [
              { request_id: "req-1", code: "482910", client_label: "Chrome Ext", status: "pending", created_at: "", expires_at: "" },
            ],
          },
        },
      }),
      "mistral.live": () => ({
        stats_version: 1,
        primary_route: { id: "local", kind: "local", label: "Local", model: "qwen" },
        route_health: {},
        window_1m: { segments: 5, requests: 2, successes: 5, failures: 0, cache_hits: 2, p50_ms: 80 },
        recent_segments: [],
        curate_running: false,
        inflight_unique: 0,
        store_cache: { lookups: 10, hits: 6 },
      }),
      "mistral.stats": () => ({ window: "today", total_segments: 42, clients: [] }),
      "mistral.clients.pair.approve": () => ({ ok: true }),
    });

    render(
      <MistralWorkbench
        client={client}
        viewProps={{
          instanceId: "inst-1",
          nodeId: "local",
          capability: "mistral",
          generation: 1,
          viewId: "workbench",
          theme: "dark",
          locale: "zh-CN",
          renderMode: "standard",
          activeSubTab: "overview",
          onSyncSubTabs,
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("482910")).toBeTruthy();
    });
    expect(onSyncSubTabs).toHaveBeenCalled();

    fireEvent.click(screen.getByText("批准配对"));
    await waitFor(() => {
      expect(client.invoke).toHaveBeenCalledWith("mistral.clients.pair.approve", { request_id: "req-1" }, undefined);
    });
  });

  it("translates text in translate tab via mistral.translate RPC", async () => {
    const client = createMockClient({
      "mistral.status": () => ({
        running: true,
        status: {
          version: "v0.2.14",
          platform: "windows",
          selected_backend: "cpu",
          endpoint: "http://127.0.0.1:19820",
          status: { state: "ready", backend: "cpu", model: "m", revision: "1", updated_at: "", active: 0, requests: 0 },
          settings: { theme: "system", language: "", backend: "auto", model: "m", auto_start: false, idle_minutes: 10, engine: "llama", default_target_lang: "zh-CN" },
          temp_storage: {},
          ocr: { installed: false, running: false, state: "idle", download_bytes: 0, disk_bytes: 0, engine: "rapidocr", license: "Apache-2.0", platform_capture: false },
          operations: [],
          deployments: [],
        },
      }),
      "mistral.live": () => ({
        stats_version: 1,
        primary_route: { id: "local", kind: "local", label: "Local", model: "m" },
        route_health: {},
        window_1m: { segments: 0, requests: 0, successes: 0, failures: 0, cache_hits: 0, p50_ms: 0 },
        recent_segments: [],
        curate_running: false,
        inflight_unique: 0,
        store_cache: { lookups: 0, hits: 0 },
      }),
      "mistral.translate": () => ({
        segments: [{ source: "hello", translation: "你好" }],
        model_used: "gpt-test",
        detected_source_lang: "en",
      }),
    });

    render(
      <MistralWorkbench
        client={client}
        viewProps={{
          instanceId: "inst-1",
          nodeId: "local",
          capability: "mistral",
          generation: 1,
          viewId: "workbench",
          theme: "light",
          locale: "en-US",
          renderMode: "standard",
          activeSubTab: "translate",
        }}
      />,
    );

    const input = await screen.findByPlaceholderText("Enter text to translate...");
    fireEvent.change(input, { target: { value: "hello" } });
    fireEvent.click(screen.getByText("Translate"));

    await waitFor(() => {
      expect((screen.getByLabelText("Translation") as HTMLTextAreaElement).value).toBe("你好");
    });
  });
});
