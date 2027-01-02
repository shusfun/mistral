import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { CapabilityClient, InvokeOptions } from "@berth/ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MistralApiClient } from "../src/api";
import { createTranslator } from "../src/i18n";
import type { ChannelView, ChannelsResponse } from "../src/types";
import { ChannelsView } from "../src/views/ChannelsView";

afterEach(() => {
  cleanup();
});

function createMockClient(handlers: Record<string, (input: unknown, options?: InvokeOptions) => unknown>) {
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
  };
  return { client, invoke };
}

function makeChannel(overrides: Partial<ChannelView> & { id: string; label: string }): ChannelView {
  return {
    id: overrides.id,
    label: overrides.label,
    kind: overrides.kind ?? "llm",
    protocol: overrides.protocol ?? "auto",
    base_url: overrides.base_url ?? "https://api.example.com/v1",
    model: overrides.model ?? "gpt-4o-mini",
    enabled: overrides.enabled ?? true,
    has_key: overrides.has_key ?? true,
    params: overrides.params ?? {
      temperature: 0.2,
      temperature_set: true,
      max_tokens: 4096,
      disable_thinking: true,
    },
  };
}

function getRow(rowId: string): HTMLElement {
  const row = document.querySelector(`[data-row-id="${rowId}"]`);
  if (!(row instanceof HTMLElement)) throw new Error(`row not found: ${rowId}`);
  return row;
}

function renderChannels(handlers: Record<string, (input: unknown, options?: InvokeOptions) => unknown>) {
  const { client, invoke } = createMockClient(handlers);
  const api = new MistralApiClient(client);
  const t = createTranslator("zh-CN");
  const onRefresh = vi.fn(async () => {});
  const onToast = vi.fn();
  const rendered = render(
    <ChannelsView api={api} t={t} onRefresh={onRefresh} onToast={onToast} />,
  );
  return { invoke, onRefresh, onToast, ...rendered };
}

function assertNoDangerToast(onToast: ReturnType<typeof vi.fn>) {
  for (const call of onToast.mock.calls) {
    const tone: unknown = call[1];
    expect(tone).not.toBe("danger");
    expect(["ok", "info", "warn"]).toContain(tone);
  }
}

describe("ChannelsView full business flow", () => {
  it("creates a channel with password API key input, probes models, toggles switches, and saves", async () => {
    const state: ChannelsResponse = {
      channels: [],
      route_order: [],
      cold_start_fastlane: false,
      health: {},
    };
    const { invoke, onRefresh, onToast } = renderChannels({
      "mistral.channels.list": () => ({
        ...state,
        channels: [...state.channels],
        route_order: [...state.route_order],
        health: { ...state.health },
      }),
      "mistral.channels.models": () => ({
        ok: true,
        models: { items: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] },
      }),
      "mistral.channels.save": (input) => {
        const payload = input as { channel: Record<string, unknown> };
        const saved = makeChannel({
          id: "ch-new",
          label: String(payload.channel.label ?? ""),
          base_url: String(payload.channel.base_url ?? ""),
          model: String(payload.channel.model ?? ""),
          enabled: Boolean(payload.channel.enabled),
        });
        state.channels = [saved];
        state.route_order = [saved.id];
        return { ok: true };
      },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("mistral.channels.list", {}, undefined);
    });

    fireEvent.click(screen.getByRole("button", { name: "新增渠道" }));
    const dialog = await screen.findByRole("dialog", { name: "新增渠道" });

    const labelInput = within(dialog).getByLabelText("渠道名称");
    expect(labelInput).toBeInstanceOf(HTMLInputElement);
    expect((labelInput as HTMLInputElement).type).toBe("text");

    const baseUrlInput = within(dialog).getByLabelText("接口地址 Base URL");
    expect(baseUrlInput).toBeInstanceOf(HTMLInputElement);
    expect((baseUrlInput as HTMLInputElement).type).toBe("url");

    const apiKeyInput = within(dialog).getByLabelText("API Key（留空表示保留现有密钥）");
    expect(apiKeyInput).toBeInstanceOf(HTMLInputElement);
    expect(apiKeyInput.tagName).toBe("INPUT");
    expect((apiKeyInput as HTMLInputElement).type).toBe("password");
    expect(apiKeyInput.getAttribute("style") ?? "").not.toMatch(/webkit-text-security/i);
    expect(apiKeyInput.style.getPropertyValue("-webkit-text-security")).toBe("");
    const pluginCss = readFileSync(path.resolve(__dirname, "../src/styles.css"), "utf8");
    expect(pluginCss).not.toMatch(/webkit-text-security/i);

    fireEvent.change(labelInput, { target: { value: "DeepSeek 主通道" } });
    fireEvent.change(baseUrlInput, { target: { value: "https://api.deepseek.com/v1" } });
    fireEvent.change(apiKeyInput, { target: { value: "sk-test-secret-01" } });

    const modelInput = within(dialog).getByLabelText("默认模型");
    const maxTokensInput = within(dialog).getByLabelText("最大输出 Tokens");
    const tempInput = within(dialog).getByLabelText("温度（留空由模型决定）");
    expect((maxTokensInput as HTMLInputElement).type).toBe("number");
    expect((tempInput as HTMLInputElement).type).toBe("number");

    fireEvent.click(within(dialog).getByRole("button", { name: "拉取模型" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "mistral.channels.models",
        {
          draft: {
            kind: "llm",
            protocol: "auto",
            base_url: "https://api.deepseek.com/v1",
            api_key: "sk-test-secret-01",
          },
        },
        undefined,
      );
      expect(onToast).toHaveBeenCalledWith("已拉取 2 个可用模型", "ok");
    });

    expect((modelInput as HTMLInputElement).value).toBe("deepseek-chat");
    fireEvent.change(modelInput, { target: { value: "deepseek-reasoner" } });
    fireEvent.change(maxTokensInput, { target: { value: "2048" } });
    fireEvent.change(tempInput, { target: { value: "0.35" } });

    const enabledSwitch = within(dialog).getByRole("switch", { name: "启用此渠道" });
    const thinkingSwitch = within(dialog).getByRole("switch", { name: "关闭思考链（Thinking）" });
    expect(enabledSwitch.getAttribute("aria-checked")).toBe("true");
    expect(thinkingSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(enabledSwitch);
    fireEvent.click(thinkingSwitch);
    expect(enabledSwitch.getAttribute("aria-checked")).toBe("false");
    expect(thinkingSwitch.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "mistral.channels.save",
        {
          channel: {
            label: "DeepSeek 主通道",
            kind: "llm",
            protocol: "auto",
            base_url: "https://api.deepseek.com/v1",
            api_key: "sk-test-secret-01",
            model: "deepseek-reasoner",
            enabled: false,
            params: {
              temperature: 0.35,
              temperature_set: true,
              max_tokens: 2048,
              disable_thinking: false,
            },
          },
        },
        undefined,
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    expect(onToast).toHaveBeenCalledWith("已保存", "ok");
    expect(onRefresh).toHaveBeenCalled();
    expect(screen.queryAllByTestId("ext-banner")).toHaveLength(0);
    assertNoDangerToast(onToast);
  });

  it("edits an existing channel with empty API key placeholder and preserves key on save", async () => {
    const ch = makeChannel({
      id: "ch-1",
      label: "OpenAI 备用",
      base_url: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      params: { temperature: 0.4, temperature_set: true, max_tokens: 3000, disable_thinking: true },
    });
    const state: ChannelsResponse = {
      channels: [ch],
      route_order: ["ch-1"],
      cold_start_fastlane: false,
      health: { "ch-1": { state: "ok" } },
    };
    const { invoke, onToast } = renderChannels({
      "mistral.channels.list": () => ({
        ...state,
        channels: [...state.channels],
        route_order: [...state.route_order],
        health: { ...state.health },
      }),
      "mistral.channels.save": (input) => {
        const payload = input as { channel: Record<string, unknown> };
        state.channels = [
          makeChannel({
            id: "ch-1",
            label: String(payload.channel.label ?? ""),
            base_url: String(payload.channel.base_url ?? ""),
            model: String(payload.channel.model ?? ""),
          }),
        ];
        return { ok: true };
      },
    });

    await waitFor(() => {
      expect(screen.getByText("OpenAI 备用")).toBeTruthy();
    });

    fireEvent.click(within(getRow("ch-1")).getByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑渠道：OpenAI 备用" });

    const labelInput = within(dialog).getByLabelText("渠道名称") as HTMLInputElement;
    const baseUrlInput = within(dialog).getByLabelText("接口地址 Base URL") as HTMLInputElement;
    const apiKeyInput = within(dialog).getByLabelText("API Key（留空表示保留现有密钥）") as HTMLInputElement;
    const modelInput = within(dialog).getByLabelText("默认模型") as HTMLInputElement;
    const maxTokensInput = within(dialog).getByLabelText("最大输出 Tokens") as HTMLInputElement;
    const tempInput = within(dialog).getByLabelText("温度（留空由模型决定）") as HTMLInputElement;

    expect(labelInput.value).toBe("OpenAI 备用");
    expect(baseUrlInput.value).toBe("https://api.openai.com/v1");
    expect(modelInput.value).toBe("gpt-4o-mini");
    expect(maxTokensInput.value).toBe("3000");
    expect(tempInput.value).toBe("0.4");
    expect(apiKeyInput.type).toBe("password");
    expect(apiKeyInput.value).toBe("");
    expect(apiKeyInput.placeholder).toBe("留空表示保留现有密钥");

    fireEvent.change(labelInput, { target: { value: "OpenAI 生产" } });
    fireEvent.change(modelInput, { target: { value: "gpt-4.1-mini" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "mistral.channels.save",
        {
          channel: {
            id: "ch-1",
            label: "OpenAI 生产",
            kind: "llm",
            protocol: "auto",
            base_url: "https://api.openai.com/v1",
            model: "gpt-4.1-mini",
            enabled: true,
            params: {
              temperature: 0.4,
              temperature_set: true,
              max_tokens: 3000,
              disable_thinking: true,
            },
          },
        },
        undefined,
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    const saveCall = invoke.mock.calls.find((call) => call[0] === "mistral.channels.save");
    expect(saveCall?.[1]).toBeDefined();
    expect("api_key" in (saveCall?.[1] as { channel: Record<string, unknown> }).channel).toBe(false);
    expect(onToast).toHaveBeenCalledWith("已保存", "ok");
    assertNoDangerToast(onToast);
  });

  it("handles ExtAnchoredMenu move constraints, reorder RPC, and delete confirmation", async () => {
    const ch1 = makeChannel({ id: "ch-1", label: "主通道" });
    const ch2 = makeChannel({ id: "ch-2", label: "备通道" });
    const state: ChannelsResponse = {
      channels: [ch1, ch2],
      route_order: ["ch-1", "ch-2"],
      cold_start_fastlane: true,
      health: { "ch-1": { state: "ok" }, "ch-2": { state: "ok" } },
    };
    const { invoke, onToast } = renderChannels({
      "mistral.channels.list": () => ({
        ...state,
        channels: [...state.channels],
        route_order: [...state.route_order],
        health: { ...state.health },
      }),
      "mistral.channels.order": (input) => {
        const payload = input as { route_order: string[]; cold_start_fastlane?: boolean };
        state.route_order = payload.route_order;
        state.cold_start_fastlane = Boolean(payload.cold_start_fastlane);
        return { ok: true };
      },
      "mistral.channels.delete": (input) => {
        const payload = input as { id: string };
        state.channels = state.channels.filter((c) => c.id !== payload.id);
        state.route_order = state.route_order.filter((id) => id !== payload.id);
        return { ok: true };
      },
    });

    await waitFor(() => {
      expect(screen.getByText("主通道")).toBeTruthy();
      expect(screen.getByText("备通道")).toBeTruthy();
    });

    // 首行菜单：「上移」禁用，「下移」可用
    fireEvent.click(within(getRow("ch-1")).getByRole("button", { name: "更多操作" }));
    let menu = await screen.findByRole("menu", { name: "更多操作" });
    const firstMoveUp = within(menu).getByRole("menuitem", { name: "上移" }) as HTMLButtonElement;
    const firstMoveDown = within(menu).getByRole("menuitem", { name: "下移" }) as HTMLButtonElement;
    expect(firstMoveUp.disabled).toBe(true);
    expect(firstMoveDown.disabled).toBe(false);

    // 点击「下移」触发顺序保存 RPC，并等待重渲染完成（ch-1 变为第 2 行）且 busy 解除
    fireEvent.click(firstMoveDown);
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        "mistral.channels.order",
        { route_order: ["ch-2", "ch-1"], cold_start_fastlane: true },
        undefined,
      );
      expect(onToast).toHaveBeenCalledWith("路由顺序已更新", "ok");
      expect(within(getRow("ch-1")).getByText("2")).toBeTruthy();
      expect(within(getRow("ch-2")).getByText("1")).toBeTruthy();
      const editBtn = within(getRow("ch-1")).getByRole("button", { name: "编辑" }) as HTMLButtonElement;
      expect(editBtn.disabled).toBe(false);
    });

    // 交换后 ch-1 成为末行：「下移」禁用，「上移」可用
    fireEvent.click(within(getRow("ch-1")).getByRole("button", { name: "更多操作" }));
    menu = await screen.findByRole("menu", { name: "更多操作" });
    const lastMoveUp = within(menu).getByRole("menuitem", { name: "上移" }) as HTMLButtonElement;
    const lastMoveDown = within(menu).getByRole("menuitem", { name: "下移" }) as HTMLButtonElement;
    expect(lastMoveUp.disabled).toBe(false);
    expect(lastMoveDown.disabled).toBe(true);

    // 点击「删除」打开确认弹窗并确认
    fireEvent.click(within(menu).getByRole("menuitem", { name: "删除" }));
    const confirmDialog = await screen.findByRole("dialog");
    expect(within(confirmDialog).getByText("删除渠道")).toBeTruthy();
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "删除" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("mistral.channels.delete", { id: "ch-1" }, undefined);
      expect(onToast).toHaveBeenCalledWith("渠道已删除", "ok");
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    expect(screen.queryByText("主通道")).toBeNull();
    assertNoDangerToast(onToast);
  });

  it("shows single-slot error feedback on test and save failures without danger toasts or stacked banners", async () => {
    let testCall = 0;
    const ch = makeChannel({ id: "ch-err", label: "故障通道" });
    const state: ChannelsResponse = {
      channels: [ch],
      route_order: ["ch-err"],
      cold_start_fastlane: false,
      health: { "ch-err": { state: "ok" } },
    };
    const { onToast } = renderChannels({
      "mistral.channels.list": () => state,
      "mistral.channels.test": () => {
        testCall += 1;
        if (testCall === 1) {
          return { ok: false, latency_ms: 120, error: "upstream_502" };
        }
        throw { reason: "timeout" };
      },
      "mistral.channels.save": () => {
        throw { code: "network_error", message: "save_boom" };
      },
    });

    await waitFor(() => {
      expect(screen.getByText("故障通道")).toBeTruthy();
    });

    // 第一次测试失败（返回 ok:false）
    fireEvent.click(within(getRow("ch-err")).getByRole("button", { name: "测试" }));
    await waitFor(() => {
      const banners = screen.getAllByTestId("ext-banner");
      expect(banners).toHaveLength(1);
      expect(banners[0]?.textContent).toContain("upstream_502");
    });

    // 第二次测试抛错：仍只保留 1 条页顶 ExtBanner
    fireEvent.click(within(getRow("ch-err")).getByRole("button", { name: "测试" }));
    await waitFor(() => {
      const banners = screen.getAllByTestId("ext-banner");
      expect(banners).toHaveLength(1);
      expect(banners[0]?.textContent).toContain("请求超时或已取消");
    });

    // 弹窗内保存抛错：回显在弹窗内单个 role="alert"，弹窗不关闭，且不叠加页顶 ExtBanner
    fireEvent.click(within(getRow("ch-err")).getByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑渠道：故障通道" });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));

    await waitFor(() => {
      const dialogAlerts = within(dialog).getAllByRole("alert");
      expect(dialogAlerts).toHaveLength(1);
      expect(dialogAlerts[0]?.textContent).toContain("save_boom");
    });

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getAllByTestId("ext-banner")).toHaveLength(1);
    expect(onToast).not.toHaveBeenCalled();
  });

  it("emits info toast when probing models returns an empty list", async () => {
    const { onToast } = renderChannels({
      "mistral.channels.list": () => ({ channels: [], route_order: [], cold_start_fastlane: false, health: {} }),
      "mistral.channels.models": () => ({ ok: true, models: { items: [] } }),
    });

    await screen.findByRole("button", { name: "新增渠道" });
    fireEvent.click(screen.getByRole("button", { name: "新增渠道" }));
    const dialog = await screen.findByRole("dialog", { name: "新增渠道" });
    fireEvent.change(within(dialog).getByLabelText("接口地址 Base URL"), {
      target: { value: "https://empty.example.com/v1" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "拉取模型" }));

    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith("已拉取 0 个可用模型", "info");
    });
    assertNoDangerToast(onToast);
  });
});
