import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  CapabilityClient,
  CapabilitySidecarEvent,
  ExtensionFilesApi,
  InvokeOptions,
  SlotContribution,
  WorkspaceViewSpec,
} from "@berth/ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import extensionModule, { activate, buildDefaultSubTabs, sdkMajor } from "../src/index";
import { MistralWorkbench } from "../src/views/MistralWorkbench";

afterEach(() => {
  cleanup();
});

function createMockClient(
  handlers: Record<string, (input: unknown, options?: InvokeOptions) => unknown>,
): CapabilityClient & {
  invoke: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  emitEvent: (ev: CapabilitySidecarEvent) => void;
} {
  const listeners = new Set<(ev: CapabilitySidecarEvent) => void>();
  const invoke = vi.fn(
    async <TOutput = unknown>(
      method: string,
      input?: Record<string, unknown>,
      options?: InvokeOptions,
    ): Promise<TOutput> => {
      const fn = handlers[method];
      if (!fn) throw new Error(`unexpected method: ${method}`);
      return (await fn(input, options)) as TOutput;
    },
  );
  const cancel = vi.fn(async () => {});
  return {
    invoke: invoke as CapabilityClient["invoke"] & ReturnType<typeof vi.fn>,
    plan: vi.fn() as CapabilityClient["plan"],
    apply: vi.fn() as CapabilityClient["apply"],
    watch: vi.fn() as CapabilityClient["watch"],
    cancel,
    onEvent: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    emitEvent: (ev) => {
      for (const fn of listeners) fn(ev);
    },
  };
}

function baseStatus(overrides?: Record<string, unknown>) {
  return {
    running: true,
    url: "http://127.0.0.1:19820",
    extension_dir: "C:/work/extension",
    status: {
      version: "v0.2.14",
      platform: "windows",
      selected_backend: "cuda",
      endpoint: "http://127.0.0.1:19820",
      status: { state: "ready", backend: "cuda", model: "qwen", revision: "1", updated_at: "", active: 0, requests: 3 },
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
      ocr: { installed: true, running: false, state: "idle", download_bytes: 1024, disk_bytes: 2048, engine: "rapidocr", license: "Apache-2.0" },
      operations: [],
      deployments: [],
      glossary: { pending: 0 },
      ...(overrides ?? {}),
    },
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
    const toast = vi.fn();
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
      ui: { toast },
    });
    expect(mount).toHaveBeenCalledTimes(1);
    const mounted = mount.mock.calls[0]?.[0] as WorkspaceViewSpec | undefined;
    expect(mounted).toBeDefined();
    expect(mounted?.slotKind).toBe("workspace.view");
    expect(mounted?.subnavLayout).toBe("sidebar");
    expect(mounted?.defaultTabs).toHaveLength(9);
  });

  it("renders overview, receives live service.status events, and approves pairing", async () => {
    const onSyncSubTabs = vi.fn();
    const client = createMockClient({
      "mistral.status": () => baseStatus({ glossary: { pending: 3 } }),
      "mistral.live": () => emptyLive,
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
      expect(onSyncSubTabs).toHaveBeenCalled();
    });

    // Push a real-time service.status event with a pending pairing ticket
    act(() => {
      client.emitEvent({
        topic: "service.status",
        data: {
          ...baseStatus().status,
          extension: {
            directory: "C:/work/extension",
            bundle_version: "0.2.14",
            paired: false,
            connected_recent: true,
            grants: [],
            pending_pairings: [
              { request_id: "req-1", code: "482910", client_label: "Chrome Ext", status: "pending", created_at: "", expires_at: "" },
            ],
          },
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByText("482910")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("批准配对"));
    await waitFor(() => {
      expect(client.invoke).toHaveBeenCalledWith("mistral.clients.pair.approve", { request_id: "req-1" }, undefined);
    });
  });

  it("streams text translation via mistral.translate.stream and supports cancellation", async () => {
    const client = createMockClient({
      "mistral.status": () => baseStatus(),
      "mistral.live": () => emptyLive,
      "mistral.capabilities": () => ({ limits: { max_segments: 256, max_segment_chars: 8000, max_total_chars: 64000 } }),
      "mistral.translate.stream": (_input, options) => {
        options?.onEvent?.({
          topic: "translate.stream",
          requestId: options.requestId,
          data: { type: "segment", index: 0, translation: "你好世界", channel: "local", model: "qwen", source_kind: "local" },
        });
        options?.onEvent?.({
          topic: "translate.stream",
          requestId: options.requestId,
          data: { type: "done", completed: 1, failed: 0, detected_source_lang: "en" },
        });
        return { type: "done", completed: 1, failed: 0 };
      },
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

    const input = await screen.findByPlaceholderText("Enter text to translate (Ctrl+Enter)...");
    fireEvent.change(input, { target: { value: "Hello world" } });
    fireEvent.click(screen.getByText("Translate"));

    await waitFor(() => {
      expect(screen.getByText("你好世界")).toBeTruthy();
    });
  });

  it("imports local GGUF model via ctx.files.pick and mistral.models.import", async () => {
    const files: ExtensionFilesApi = {
      pick: vi.fn(async () => ({
        entries: [{ path: "D:/models/qwen.gguf", name: "qwen.gguf", size: 1024, isDir: false }],
      })),
      stage: vi.fn(),
      releaseStaged: vi.fn(),
    };
    const client = createMockClient({
      "mistral.status": () => baseStatus(),
      "mistral.live": () => emptyLive,
      "mistral.models.list": () => ({ models: [], deployments: [] }),
      "mistral.catalog.get": () => ({ assets: [] }),
      "mistral.devices": () => ({ os: "windows", arch: "amd64", cpu: true, metal: false, cuda: true, cpu_cores: 8, memory: "32 GB", gpus: ["RTX"] }),
      "mistral.models.import": () => ({ id: "op-1", kind: "import", state: "running", progress: 0, total: 1, step: "importing", updated_at: "" }),
    });

    render(
      <MistralWorkbench
        client={client}
        files={files}
        viewProps={{
          instanceId: "inst-1",
          nodeId: "local",
          capability: "mistral",
          generation: 1,
          viewId: "workbench",
          theme: "dark",
          locale: "en-US",
          renderMode: "standard",
          activeSubTab: "local-models",
        }}
      />,
    );

    fireEvent.click(await screen.findByText("Models & Assets"));
    fireEvent.click(await screen.findByText("Import GGUF File"));

    await waitFor(() => {
      expect(files.pick).toHaveBeenCalled();
      expect(client.invoke).toHaveBeenCalledWith("mistral.models.import", { source: "D:/models/qwen.gguf" }, undefined);
    });
  });

  it("imports glossary pack via ctx.files.pick and mistral.packs.import", async () => {
    const files: ExtensionFilesApi = {
      pick: vi.fn(async () => ({
        entries: [{ path: "D:/packs/core.jsonl.gz", name: "core.jsonl.gz", size: 2048, isDir: false }],
      })),
      stage: vi.fn(),
      releaseStaged: vi.fn(),
    };
    const client = createMockClient({
      "mistral.status": () => baseStatus(),
      "mistral.live": () => emptyLive,
      "mistral.glossary.list": () => ({
        target_lang: "zh-CN",
        entries: [],
        protected_terms: [],
        curate_config: { enabled: false, frequency: "daily", interval_hours: 24, schedule_mode: "idle", window_start: "00:00", window_end: "06:00", daily_call_limit: 5, auto_adopt_mode: "all_pending" },
        curate_models: [],
        batches: [],
      }),
      "mistral.packs.list": () => ({ packs: [] }),
      "mistral.revisions.list": () => ({ items: [] }),
      "mistral.packs.import": () => ({ manifest: { id: "core" } }),
    });

    render(
      <MistralWorkbench
        client={client}
        files={files}
        viewProps={{
          instanceId: "inst-1",
          nodeId: "local",
          capability: "mistral",
          generation: 1,
          viewId: "workbench",
          theme: "dark",
          locale: "en-US",
          renderMode: "standard",
          activeSubTab: "glossary",
        }}
      />,
    );

    fireEvent.click(await screen.findByText("Packs"));
    fireEvent.click(await screen.findByText("Pick Pack File"));

    await waitFor(() => {
      expect(files.pick).toHaveBeenCalled();
      expect(client.invoke).toHaveBeenCalledWith(
        "mistral.packs.import",
        { path: "D:/packs/core.jsonl.gz", source: "core.jsonl.gz" },
        undefined,
      );
    });
  });

  it("cancels in-flight streaming translation via client.cancel", async () => {
    let resolveStream!: (v: unknown) => void;
    let capturedReqId = "";
    const client = createMockClient({
      "mistral.status": () => baseStatus(),
      "mistral.live": () => emptyLive,
      "mistral.capabilities": () => ({ limits: { max_segments: 256, max_segment_chars: 8000, max_total_chars: 64000 } }),
      "mistral.translate.stream": (_input, options) => {
        capturedReqId = options?.requestId ?? "";
        return new Promise((resolve) => {
          resolveStream = resolve;
        });
      },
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

    const input = await screen.findByPlaceholderText("Enter text to translate (Ctrl+Enter)...");
    fireEvent.change(input, { target: { value: "Long paragraph" } });
    fireEvent.click(screen.getByText("Translate"));

    const cancelBtn = await screen.findByText("Cancel (Esc)");
    fireEvent.click(cancelBtn);

    await waitFor(() => {
      expect(capturedReqId).not.toBe("");
      expect(client.cancel).toHaveBeenCalledWith(capturedReqId);
    });
    resolveStream({ type: "done", completed: 0, failed: 0 });
  });

  it("picks image via ctx.files.pick with include_image_preview and stages dropped pack with releaseStaged", async () => {
    const files: ExtensionFilesApi = {
      pick: vi.fn(async () => ({
        entries: [{ path: "D:/imgs/sample.png", name: "sample.png", size: 512, isDir: false }],
      })),
      stage: vi.fn(async () => ({
        stageId: "stg_abc123",
        path: "C:/work/.berth-staged/stg_abc123.jsonl.gz",
        relativePath: ".berth-staged/stg_abc123.jsonl.gz",
        name: "dropped.jsonl.gz",
        size: 128,
        sha256: "deadbeef",
        expiresAt: "2027-01-01T12:00:00Z",
      })),
      releaseStaged: vi.fn(async () => {}),
    };
    const client = createMockClient({
      "mistral.status": () => baseStatus(),
      "mistral.live": () => emptyLive,
      "mistral.capabilities": () => ({ limits: { max_segments: 256, max_segment_chars: 8000, max_total_chars: 64000 } }),
      "mistral.translate": () => ({
        segments: [{ source: "Hello", translation: "你好", box: [0.1, 0.1, 0.5, 0.2] }],
        ocr_text: "Hello",
        ocr_ms: 42,
        image_data_url: "data:image/png;base64,iVBORw0KGgo=",
      }),
      "mistral.glossary.list": () => ({
        target_lang: "zh-CN",
        entries: [],
        protected_terms: [],
        curate_config: { enabled: false, frequency: "daily", interval_hours: 24, schedule_mode: "idle", window_start: "00:00", window_end: "06:00", daily_call_limit: 5, auto_adopt_mode: "all_pending" },
        curate_models: [],
        batches: [],
      }),
      "mistral.packs.list": () => ({ packs: [] }),
      "mistral.revisions.list": () => ({ items: [] }),
      "mistral.packs.import": () => ({ manifest: { id: "dropped" } }),
    });

    const { rerender } = render(
      <MistralWorkbench
        client={client}
        files={files}
        viewProps={{
          instanceId: "inst-1",
          nodeId: "local",
          capability: "mistral",
          generation: 1,
          viewId: "workbench",
          theme: "dark",
          locale: "en-US",
          renderMode: "standard",
          activeSubTab: "translate",
        }}
      />,
    );

    fireEvent.click(await screen.findByText("Image"));
    fireEvent.click(await screen.findByText("Pick Image"));

    await waitFor(() => {
      expect(client.invoke).toHaveBeenCalledWith(
        "mistral.translate",
        expect.objectContaining({
          image_path: "D:/imgs/sample.png",
          include_image_preview: true,
        }),
        undefined,
      );
    });

    rerender(
      <MistralWorkbench
        client={client}
        files={files}
        viewProps={{
          instanceId: "inst-1",
          nodeId: "local",
          capability: "mistral",
          generation: 1,
          viewId: "workbench",
          theme: "dark",
          locale: "en-US",
          renderMode: "standard",
          activeSubTab: "glossary",
        }}
      />,
    );

    fireEvent.click(await screen.findByText("Packs"));
    const dropHint = await screen.findByText(/Drop a glossary pack/i);
    const dropZone = dropHint.closest(".ms-dropzone");
    expect(dropZone).toBeTruthy();
    const packFile = new File(["{}"], "dropped.jsonl.gz", { type: "application/gzip" });
    fireEvent.drop(dropZone!, { dataTransfer: { files: [packFile] } });

    await waitFor(() => {
      expect(files.stage).toHaveBeenCalled();
      expect(client.invoke).toHaveBeenCalledWith(
        "mistral.packs.import",
        { path: "C:/work/.berth-staged/stg_abc123.jsonl.gz", source: "dropped.jsonl.gz" },
        undefined,
      );
      expect(files.releaseStaged).toHaveBeenCalledWith("stg_abc123");
    });
  });

  it("shows only the single top-level offline banner and avoids contradictory cache metrics when service is stopped", async () => {
    const client = createMockClient({
      "mistral.status": () => ({ running: false }),
    });

    const { rerender } = render(
      <MistralWorkbench
        client={client}
        viewProps={{
          instanceId: "inst-1",
          nodeId: "local",
          capability: "mistral",
          generation: 1,
          viewId: "workbench",
          theme: "light",
          locale: "zh-CN",
          renderMode: "standard",
          activeSubTab: "channels",
        }}
      />,
    );

    const offlineAlerts = await screen.findAllByRole("alert");
    expect(offlineAlerts).toHaveLength(1);
    expect(offlineAlerts[0]?.textContent).toContain("Mistral 后台服务未运行或暂不可达");
    expect(offlineAlerts[0]?.textContent).not.toContain("infer");

    rerender(
      <MistralWorkbench
        client={client}
        viewProps={{
          instanceId: "inst-1",
          nodeId: "local",
          capability: "mistral",
          generation: 1,
          viewId: "workbench",
          theme: "light",
          locale: "zh-CN",
          renderMode: "standard",
          activeSubTab: "glossary",
        }}
      />,
    );

    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText(/Mistral 后台服务未运行，请等待/)).toBeNull();

    rerender(
      <MistralWorkbench
        client={client}
        viewProps={{
          instanceId: "inst-1",
          nodeId: "local",
          capability: "mistral",
          generation: 1,
          viewId: "workbench",
          theme: "light",
          locale: "zh-CN",
          renderMode: "standard",
          activeSubTab: "cache",
        }}
      />,
    );

    const strip = screen.getByTestId("metric-strip");
    expect(strip.textContent).not.toContain("0 B");
    expect(strip.textContent).toContain("—");
  });

  it("renders friendly language labels, visible select labels, and redacted copyable example", async () => {
    const client = createMockClient({
      "mistral.status": () => baseStatus(),
      "mistral.live": () => emptyLive,
      "mistral.clients.list": () => ({ clients: [] }),
      "mistral.clients.events": () => ({ events: [] }),
      "mistral.clients.policy.get": () => ({ idle_days: 90 }),
    });

    const { rerender } = render(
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
          activeSubTab: "settings",
        }}
      />,
    );

    const targetLabels = await screen.findAllByText("默认目标语言");
    expect(targetLabels.some((el) => el.classList.contains("ms-field-label"))).toBe(true);
    const uiLabels = screen.getAllByText("界面语言");
    expect(uiLabels.some((el) => el.classList.contains("ms-field-label"))).toBe(true);
    expect(screen.getAllByText("简体中文")).toHaveLength(2);
    expect(screen.getByText("自动（跟随宿主）")).toBeTruthy();

    rerender(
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
          activeSubTab: "connection",
        }}
      />,
    );

    fireEvent.click(await screen.findByText("本机 API 令牌"));
    expect(await screen.findByText("复制示例")).toBeTruthy();
    expect(screen.getByText(/Authorization: Bearer <TOKEN>/)).toBeTruthy();
    expect(client.invoke.mock.calls.some((call) => call[0] === "mistral.token.get")).toBe(false);
  });
});
