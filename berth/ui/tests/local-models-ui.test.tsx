import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CapabilityClient, ExtensionServicesApi } from "@berth/ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MistralWorkbench } from "../src/views/MistralWorkbench";

afterEach(() => {
  cleanup();
});

function createClient(handlers: Record<string, (input: unknown) => unknown>): CapabilityClient & { invoke: ReturnType<typeof vi.fn> } {
  const invoke = vi.fn(async <T = unknown>(method: string, input?: Record<string, unknown>): Promise<T> => {
    const fn = handlers[method];
    if (!fn) throw new Error(`unexpected method: ${method}`);
    return (await fn(input)) as T;
  });
  return {
    invoke: invoke as CapabilityClient["invoke"] & ReturnType<typeof vi.fn>,
    plan: vi.fn() as CapabilityClient["plan"],
    apply: vi.fn() as CapabilityClient["apply"],
    watch: vi.fn() as CapabilityClient["watch"],
  };
}

describe("LocalModelsView one-click Engine /ui via ctx.services.open", () => {
  it("issues a one-time UI ticket and calls services.open('infer', path) without copy-url fallback", async () => {
    const services: ExtensionServicesApi = {
      open: vi.fn(async () => ({ url: "http://127.0.0.1:19820/_ui-auth?ticket=tok-123" })),
    };
    const runningDeployment = {
      id: "qwen",
      model: "qwen",
      backend: "metal",
      auto_start: false,
      idle_minutes: 10,
      tuning: {},
      fingerprint: "fp1",
      status: { state: "running", backend: "metal", model: "qwen", revision: "1", updated_at: "", active: 0, requests: 1 },
      port: 29820,
    };
    const client = createClient({
      "mistral.status": () => ({
        running: true,
        url: "http://127.0.0.1:19820",
        status: {
          version: "v0.2.14",
          platform: "darwin",
          selected_backend: "metal",
          endpoint: "http://127.0.0.1:19820",
          status: runningDeployment.status,
          settings: {
            theme: "system",
            language: "",
            backend: "auto",
            model: "qwen",
            auto_start: false,
            idle_minutes: 10,
            engine: "llama",
            default_target_lang: "zh-CN",
          },
          temp_storage: { total_bytes: 0 },
          operations: [],
          deployments: [runningDeployment],
          glossary: { pending: 0 },
        },
      }),
      "mistral.live": () => ({
        stats_version: 1,
        primary_route: { id: "local", kind: "local", label: "Local", model: "qwen" },
        route_health: {},
        window_1m: { segments: 0, requests: 0, successes: 0, failures: 0, cache_hits: 0, p50_ms: 0 },
        recent_segments: [],
        curate_running: false,
        inflight_unique: 0,
        store_cache: { lookups: 0, hits: 0 },
      }),
      "mistral.models.list": () => ({ models: [], deployments: [runningDeployment] }),
      "mistral.catalog.get": () => ({ assets: [] }),
      "mistral.devices": () => ({ os: "darwin", arch: "arm64", cpu_cores: 8, memory_gb: 16, accelerator: "metal", gpus: [] }),
      "mistral.deployments.ui_ticket": () => ({
        path: "/_ui-auth?ticket=tok-123",
        expires_at: "2027-01-01T12:00:30Z",
        deployment_id: "qwen",
      }),
    });

    render(
      <MistralWorkbench
        client={client}
        services={services}
        viewProps={{
          instanceId: "mistral",
          nodeId: "local",
          capability: "mistral",
          generation: 1,
          viewId: "workbench",
          theme: "dark",
          locale: "zh-CN",
          renderMode: "standard",
          activeSubTab: "local-models",
        }}
      />,
    );

    const openBtn = await screen.findByText("打开引擎 /ui");
    expect(screen.queryByText("复制引擎 /ui")).toBeNull();
    expect(document.querySelector("[data-copy-value]")).toBeNull();

    fireEvent.click(openBtn);

    await waitFor(() => {
      expect(client.invoke).toHaveBeenCalledWith("mistral.deployments.ui_ticket", { id: "qwen" }, undefined);
      expect(services.open).toHaveBeenCalledWith("infer", "/_ui-auth?ticket=tok-123");
    });
  });
});
