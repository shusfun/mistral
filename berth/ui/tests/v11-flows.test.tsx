import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  CapabilityClient,
  CapabilitySidecarEvent,
  ExtensionServicesApi,
  InvokeOptions,
  SlotContribution,
  WorkspaceViewProps,
  WorkspaceViewSpec,
} from "@berth/ui-sdk";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MistralApiClient } from "../src/api";
import { parseLogLines } from "../src/helpers";
import { createTranslator } from "../src/i18n";
import { activate } from "../src/index";
import type { DeploymentView, StatusResponse, TabId } from "../src/types";
import { LocalModelsView } from "../src/views/LocalModelsView";
import { SettingsView } from "../src/views/SettingsView";

afterEach(() => {
  cleanup();
});

function createMockClient(handlers: Record<string, (input: unknown, options?: InvokeOptions) => unknown>) {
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
  const client: CapabilityClient = {
    invoke: invoke as CapabilityClient["invoke"],
    plan: vi.fn() as CapabilityClient["plan"],
    apply: vi.fn() as CapabilityClient["apply"],
    watch: vi.fn() as CapabilityClient["watch"],
    onEvent: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
  return {
    client,
    invoke,
    emitEvent: (ev: CapabilitySidecarEvent) => {
      for (const listener of listeners) listener(ev);
    },
  };
}

function makeStatus(overrides?: Partial<StatusResponse>): StatusResponse {
  const base: StatusResponse = {
    version: "v0.2.15",
    platform: "windows",
    selected_backend: "cuda",
    endpoint: "http://127.0.0.1:19820",
    status: {
      state: "ready",
      backend: "cuda",
      model: "qwen",
      revision: "1",
      updated_at: "",
      active: 0,
      requests: 2,
    },
    settings: {
      theme: "system",
      language: "",
      backend: "auto",
      model: "qwen",
      auto_start: false,
      idle_minutes: 10,
      max_running_deployments: 1,
      engine: "llama",
      default_target_lang: "zh-CN",
      cache_budget_bytes: 512 * 1024 * 1024,
      cache_fallback_any: false,
    },
    temp_storage: { total_bytes: 1024 },
    ocr: {
      installed: true,
      running: false,
      state: "idle",
      download_bytes: 0,
      disk_bytes: 0,
      engine: "rapidocr",
      license: "Apache-2.0",
    },
    operations: [],
    deployments: [],
    glossary: { pending: 0 },
  };
  if (!overrides) return base;
  return {
    ...base,
    ...overrides,
    ocr: overrides.ocr ?? base.ocr,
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

function getRow(rowId: string): HTMLElement {
  const row = document.querySelector(`[data-row-id="${rowId}"]`);
  if (!(row instanceof HTMLElement)) throw new Error(`row not found: ${rowId}`);
  return row;
}

function makeViewProps(activeSubTab: TabId, generation = 1): WorkspaceViewProps {
  return {
    instanceId: "inst-1",
    nodeId: "local",
    capability: "mistral",
    generation,
    viewId: "workbench",
    theme: "dark",
    locale: "zh-CN",
    renderMode: "standard",
    activeSubTab,
  };
}

function assertToastTonesValid(toastSpy: ReturnType<typeof vi.fn>) {
  for (const call of toastSpy.mock.calls) {
    const tone: unknown = call[1];
    expect(["ok", "info", "warn"]).toContain(tone);
    expect(tone).not.toBe("danger");
  }
}

describe("SettingsView full business flow", () => {
  it("updates auto_start, idle_minutes, max_running_deployments, and clears single error banner on subsequent save", async () => {
    let shouldFail = false;
    const { client, invoke } = createMockClient({
      "mistral.settings.save": () => {
        if (shouldFail) throw { reason: "timeout" };
        return { ok: true };
      },
    });
    const api = new MistralApiClient(client);
    const t = createTranslator("zh-CN");
    const onRefresh = vi.fn(async () => {});
    const onToast = vi.fn();

    render(
      <SettingsView api={api} t={t} status={makeStatus()} onRefresh={onRefresh} onToast={onToast} />,
    );

    const autoStartSwitch = screen.getByRole("switch", { name: "服务启动时自动加载默认模型" });
    expect(autoStartSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(autoStartSwitch);
    expect(autoStartSwitch.getAttribute("aria-checked")).toBe("true");

    const idleInput = screen.getByLabelText("本地模型空闲卸载时间（分钟，0 表示禁用）");
    const maxDepInput = screen.getByLabelText("最大并发运行实例数");
    expect(idleInput).toBeInstanceOf(HTMLInputElement);
    expect((idleInput as HTMLInputElement).type).toBe("number");
    expect(maxDepInput).toBeInstanceOf(HTMLInputElement);
    expect((maxDepInput as HTMLInputElement).type).toBe("number");

    fireEvent.change(idleInput, { target: { value: "25" } });
    fireEvent.change(maxDepInput, { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "mistral.settings.save",
        expect.objectContaining({
          auto_start: true,
          idle_minutes: 25,
          max_running_deployments: 3,
        }),
        undefined,
      );
      expect(onToast).toHaveBeenCalledWith("已保存", "ok");
    });

    // 保存失败 → 单槽 ExtBanner 出现且仅 1 条，不触发 danger toast
    shouldFail = true;
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      const banners = screen.getAllByTestId("ext-banner");
      expect(banners).toHaveLength(1);
      expect(banners[0]?.textContent).toContain("请求超时或已取消");
    });
    expect(onToast).toHaveBeenCalledTimes(1);

    // 再次保存成功 → 旧错误 banner 消失并触发 ok toast
    shouldFail = false;
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(screen.queryAllByTestId("ext-banner")).toHaveLength(0);
      expect(onToast).toHaveBeenCalledTimes(2);
    });
    expect(onToast.mock.calls[1]).toEqual(["已保存", "ok"]);
    assertToastTonesValid(onToast);
  });
});

describe("LocalModelsView full business flow", () => {
  it("parses structured log lines with ts, stdout, stderr, and system streams", () => {
    const entries = parseLogLines([
      "2027-01-02T12:00:01Z [system] engine starting",
      "2027-01-02T12:00:02Z model loaded successfully",
      "2027-01-02T12:00:03Z ERROR failed to allocate vram",
    ]);
    expect(entries).toEqual([
      { seq: 1, ts: "2027-01-02T12:00:01Z", stream: "system", text: "[system] engine starting" },
      { seq: 2, ts: "2027-01-02T12:00:02Z", stream: "stdout", text: "model loaded successfully" },
      { seq: 3, ts: "2027-01-02T12:00:03Z", stream: "stderr", text: "ERROR failed to allocate vram" },
    ]);
  });

  it("handles deployment create/edit, expanded details, engine /ui button, structured logs dialog, prepare, and delete", async () => {
    const deployments: DeploymentView[] = [
      {
        id: "qwen-main",
        model: "qwen2.5-7b",
        model_version: "Q4_K_M",
        backend: "cuda",
        auto_start: false,
        idle_minutes: 15,
        tuning: { context: 8192, gpu_layers: 32 },
        fingerprint: "fp-1",
        status: {
          state: "running",
          backend: "cuda",
          model: "qwen2.5-7b",
          revision: "1",
          updated_at: "",
          active: 0,
          requests: 4,
        },
        port: 29820,
      },
    ];
    const services: ExtensionServicesApi = {
      open: vi.fn(async () => ({ url: "http://127.0.0.1:29820/_ui-auth?ticket=t1" })),
    };
    const { client, invoke } = createMockClient({
      "mistral.models.list": () => ({ models: [], deployments: [...deployments] }),
      "mistral.catalog.get": () => ({ assets: [] }),
      "mistral.devices": () => ({ os: "windows", arch: "amd64", cpu_cores: 8, memory: "32 GB", gpus: ["RTX"] }),
      "mistral.deployments.save": (input) => {
        const rec = input as {
          id?: string;
          model: string;
          backend: string;
          auto_start: boolean;
          idle_minutes: number;
          tuning?: Record<string, unknown>;
        };
        const depId = rec.id ?? "new-dep";
        const idx = deployments.findIndex((d) => d.id === depId);
        const existing = idx >= 0 ? deployments[idx] : undefined;
        const nextDep: DeploymentView = {
          id: depId,
          model: rec.model,
          backend: rec.backend,
          auto_start: rec.auto_start,
          idle_minutes: rec.idle_minutes,
          tuning: rec.tuning ?? {},
          fingerprint: "fp-next",
          status: existing
            ? existing.status
            : { state: "stopped", backend: rec.backend, model: rec.model, revision: "1", updated_at: "", active: 0, requests: 0 },
        };
        if (idx >= 0) deployments[idx] = nextDep;
        else deployments.push(nextDep);
        return { ok: true };
      },
      "mistral.deployments.logs": () => ({
        logs: [
          "2027-01-02T12:00:01Z [system] boot sequence",
          "2027-01-02T12:00:02Z ready on port 29820",
          "2027-01-02T12:00:03Z ERROR cache miss spike",
        ].join("\n"),
      }),
      "mistral.deployments.prepare": () => ({ ok: true }),
      "mistral.deployments.delete": (input) => {
        const rec = input as { id: string };
        const idx = deployments.findIndex((d) => d.id === rec.id);
        if (idx >= 0) deployments.splice(idx, 1);
        return { ok: true };
      },
    });
    const api = new MistralApiClient(client);
    const t = createTranslator("zh-CN");
    const onRefresh = vi.fn(async () => {});
    const onToast = vi.fn();

    render(
      <LocalModelsView
        api={api}
        t={t}
        status={makeStatus({ deployments })}
        services={services}
        onRefresh={onRefresh}
        onToast={onToast}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("qwen-main")).toBeTruthy();
    });

    // 行内保留「打开引擎 /ui」按钮
    expect(within(getRow("qwen-main")).getByRole("button", { name: "打开引擎 /ui" })).toBeTruthy();

    // 展开行详情检查调优参数
    fireEvent.click(within(getRow("qwen-main")).getByRole("button", { name: "展开详情" }));
    const expanded = await screen.findByTestId("ext-table-expanded-qwen-main");
    expect(expanded.textContent).toContain("Q4_K_M");
    expect(expanded.textContent).toContain("8192");
    expect(expanded.textContent).toContain("32");

    // 新建部署
    fireEvent.click(screen.getByRole("button", { name: "新建部署" }));
    const createDialog = await screen.findByRole("dialog", { name: "新建部署" });
    fireEvent.change(within(createDialog).getByLabelText("实例标识"), { target: { value: "gemma-aux" } });
    fireEvent.change(within(createDialog).getByLabelText("模型标识"), { target: { value: "gemma-3-4b" } });
    fireEvent.change(within(createDialog).getByLabelText("上下文长度"), { target: { value: "16384" } });
    const autoStartSwitch = within(createDialog).getByRole("switch", { name: "随服务自动启动" });
    fireEvent.click(autoStartSwitch);
    expect(autoStartSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(createDialog).getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "mistral.deployments.save",
        expect.objectContaining({
          id: "gemma-aux",
          model: "gemma-3-4b",
          auto_start: true,
          tuning: { context: 16384 },
        }),
        undefined,
      );
      expect(onToast).toHaveBeenCalledWith("部署配置已保存", "ok");
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 通过菜单编辑新建的部署
    await waitFor(() => {
      expect(screen.getByText("gemma-aux")).toBeTruthy();
    });
    fireEvent.click(within(getRow("gemma-aux")).getByRole("button", { name: "更多操作" }));
    fireEvent.click(within(await screen.findByRole("menu", { name: "更多操作" })).getByRole("menuitem", { name: "编辑" }));
    const editDialog = await screen.findByRole("dialog", { name: "编辑部署：gemma-aux" });
    expect((within(editDialog).getByLabelText("模型标识") as HTMLInputElement).value).toBe("gemma-3-4b");
    expect((within(editDialog).getByLabelText("上下文长度") as HTMLInputElement).value).toBe("16384");
    fireEvent.change(within(editDialog).getByLabelText("上下文长度"), { target: { value: "32768" } });
    fireEvent.click(within(editDialog).getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "mistral.deployments.save",
        expect.objectContaining({ id: "gemma-aux", tuning: { context: 32768 } }),
        undefined,
      );
    });

    // 菜单「查看日志」→ ExtOverlayDialog + 结构化 ExtLogView（stderr / stdout / system / ts）
    fireEvent.click(within(getRow("qwen-main")).getByRole("button", { name: "更多操作" }));
    fireEvent.click(within(await screen.findByRole("menu", { name: "更多操作" })).getByRole("menuitem", { name: "查看日志" }));
    const logsDialog = await screen.findByRole("dialog", { name: "实例日志：qwen-main" });
    const logLines = within(logsDialog).getAllByTestId("log-line");
    expect(logLines).toHaveLength(3);
    expect(logLines[0]?.getAttribute("data-stream")).toBe("system");
    expect(logLines[0]?.getAttribute("data-ts")).toBe("2027-01-02T12:00:01Z");
    expect(logLines[1]?.getAttribute("data-stream")).toBe("stdout");
    expect(logLines[1]?.getAttribute("data-ts")).toBe("2027-01-02T12:00:02Z");
    expect(logLines[2]?.getAttribute("data-stream")).toBe("stderr");
    expect(logLines[2]?.getAttribute("data-ts")).toBe("2027-01-02T12:00:03Z");
    fireEvent.click(within(logsDialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 菜单「准备资产」
    fireEvent.click(within(getRow("gemma-aux")).getByRole("button", { name: "更多操作" }));
    fireEvent.click(within(await screen.findByRole("menu", { name: "更多操作" })).getByRole("menuitem", { name: "准备资产" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "mistral.deployments.prepare",
        expect.objectContaining({ id: "gemma-aux", model: "gemma-3-4b" }),
        undefined,
      );
      expect(onToast).toHaveBeenCalledWith("已开始准备部署资产", "ok");
    });

    // 菜单「删除」→ 确认弹窗
    fireEvent.click(within(getRow("gemma-aux")).getByRole("button", { name: "更多操作" }));
    fireEvent.click(within(await screen.findByRole("menu", { name: "更多操作" })).getByRole("menuitem", { name: "删除" }));
    const confirmDialog = await screen.findByRole("dialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "删除" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("mistral.deployments.delete", { id: "gemma-aux" }, undefined);
      expect(onToast).toHaveBeenCalledWith("部署实例已删除", "ok");
    });

    assertToastTonesValid(onToast);
  });
});

describe("MistralWorkbench toast routing and single-slot alert conservation", () => {
  function mountViaActivate(client: CapabilityClient, toastSpy: ReturnType<typeof vi.fn>) {
    const mount = vi.fn((_c: SlotContribution) => vi.fn());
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
      ui: { toast: toastSpy },
    });
    const spec = mount.mock.calls[0]?.[0] as WorkspaceViewSpec<ReactNode> | undefined;
    if (!spec) throw new Error("workspace.view was not mounted");
    return spec.component;
  }

  it("routes all transient successes through ctx.ui.toast without danger tones or success ExtBanners", async () => {
    const toastSpy = vi.fn();
    const { client, emitEvent } = createMockClient({
      "mistral.status": () => ({
        running: true,
        url: "http://127.0.0.1:19820",
        status: makeStatus({
          extension: {
            directory: "C:/ext",
            bundle_version: "0.2.15",
            paired: false,
            connected_recent: true,
            grants: [],
            pending_pairings: [
              { request_id: "pair-1", code: "123456", client_label: "Browser", status: "pending", created_at: "", expires_at: "" },
            ],
          },
          operations: [
            { id: "op-run", kind: "download", state: "running", progress: 1, total: 2, step: "fetching", updated_at: "", trace_id: "tr-1" },
          ],
        }),
      }),
      "mistral.live": () => emptyLive,
      "mistral.stats": () => ({ window: "today", total_segments: 0, clients: [] }),
      "mistral.clients.pair.approve": () => ({ ok: true }),
      "mistral.tasks.cancel": () => ({ ok: true }),
      "mistral.channels.list": () => ({ channels: [], route_order: [], cold_start_fastlane: false, health: {} }),
      "mistral.channels.save": () => ({ ok: true }),
      "mistral.settings.save": () => ({ ok: true }),
      "mistral.cache.stats": () => ({ used_bytes: 1024, budget_bytes: 512 * 1024 * 1024, scopes: [] }),
    });

    const WorkbenchEntry = mountViaActivate(client, toastSpy);
    const { rerender } = render(<WorkbenchEntry {...makeViewProps("overview")} />);

    // 批准配对 → toast("ok")
    fireEvent.click(await screen.findByRole("button", { name: "批准配对" }));
    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith("已批准客户端配对", "ok");
    });

    // 取消任务 → toast("info")
    fireEvent.click(await screen.findByRole("button", { name: "取消任务" }));
    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith("已请求取消任务", "info");
    });

    // 渠道保存 → toast("ok")
    rerender(<WorkbenchEntry {...makeViewProps("channels")} />);
    fireEvent.click(await screen.findByRole("button", { name: "新增渠道" }));
    const chDialog = await screen.findByRole("dialog", { name: "新增渠道" });
    fireEvent.change(within(chDialog).getByLabelText("渠道名称"), { target: { value: "Ch1" } });
    fireEvent.change(within(chDialog).getByLabelText("接口地址 Base URL"), { target: { value: "https://a.example/v1" } });
    fireEvent.click(within(chDialog).getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(toastSpy).toHaveBeenCalledWith("已保存", "ok");
    });

    // 设置保存 → toast("ok")
    rerender(<WorkbenchEntry {...makeViewProps("settings")} />);
    fireEvent.click(await screen.findByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(toastSpy.mock.calls.filter((c) => c[0] === "已保存" && c[1] === "ok").length).toBeGreaterThanOrEqual(2);
    });

    // 缓存策略保存 → toast("ok")
    rerender(<WorkbenchEntry {...makeViewProps("cache")} />);
    await screen.findByLabelText("缓存预算（MiB）");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(toastSpy.mock.calls.filter((c) => c[0] === "已保存" && c[1] === "ok").length).toBeGreaterThanOrEqual(3);
    });

    // 实时任务完成事件 → toast("ok")
    act(() => {
      emitEvent({
        topic: "service.status",
        data: makeStatus({
          operations: [
            { id: "op-run", kind: "download", state: "success", progress: 2, total: 2, step: "done", updated_at: "", trace_id: "tr-1" },
          ],
        }),
      });
    });
    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith("后台任务已完成：download", "ok");
    });

    assertToastTonesValid(toastSpy);
    const successBanners = document.querySelectorAll('[data-testid="ext-banner"][data-kind="success"]');
    expect(successBanners).toHaveLength(0);
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  });

  it("enforces maxVisible={1} on ExtBannerStack when offline, reauth_required, and global error occur together", async () => {
    let statusCall = 0;
    const toastSpy = vi.fn();
    const { client } = createMockClient({
      "mistral.status": () => {
        statusCall += 1;
        if (statusCall === 1) {
          return { running: false, reauth_required: true, reauth_reason: "token_expired" };
        }
        throw { code: "network_error", message: "status_poll_failed" };
      },
    });

    const WorkbenchEntry = mountViaActivate(client, toastSpy);
    const { rerender } = render(<WorkbenchEntry {...makeViewProps("overview", 1)} />);

    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.getAttribute("data-banner-id")).toBe("service-down");
    });

    // 触发第二轮 refresh 抛错，使 service-down + reauth-required + global-banner 三者并发
    rerender(<WorkbenchEntry {...makeViewProps("overview", 2)} />);
    await waitFor(() => {
      expect(statusCall).toBe(2);
    });

    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.getAttribute("data-banner-id")).toBe("service-down");
    assertToastTonesValid(toastSpy);
  });
});
