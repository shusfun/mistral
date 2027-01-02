import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { CapabilityClient } from "@berth/ui-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MistralApiClient } from "../src/api";
import { createTranslator } from "../src/i18n";
import { ConnectionView } from "../src/views/ConnectionView";

afterEach(() => {
  cleanup();
});

function createClient(
  handlers: Record<string, (input: unknown) => unknown>,
): CapabilityClient & { invoke: ReturnType<typeof vi.fn> } {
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

function setupConnectionView(tokenValue = "ms_admin_secret_token_9876543210") {
  const client = createClient({
    "mistral.clients.list": () => ({ clients: [] }),
    "mistral.clients.events": () => ({ events: [] }),
    "mistral.clients.policy.get": () => ({ idle_days: 90 }),
    "mistral.token.get": () => ({ token: tokenValue }),
  });
  const api = new MistralApiClient(client);
  const t = createTranslator("zh-CN");
  const onRefresh = vi.fn(async () => {});
  render(
    <ConnectionView
      api={api}
      t={t}
      sidecarStatus={{
        running: true,
        url: "http://127.0.0.1:19820",
        extension_dir: "C:/work/extension",
      }}
      onRefresh={onRefresh}
    />,
  );
  return { client, tokenValue };
}

function tokenGetCalls(client: { invoke: ReturnType<typeof vi.fn> }): number {
  return client.invoke.mock.calls.filter((call) => call[0] === "mistral.token.get").length;
}

describe("ConnectionView local API token reveal confirmation", () => {
  it("never calls mistral.token.get on mount or when switching to the API token sub-tab", async () => {
    const { client } = setupConnectionView();

    await waitFor(() => {
      expect(client.invoke).toHaveBeenCalledWith("mistral.clients.list", { status: "active" }, undefined);
    });
    expect(tokenGetCalls(client)).toBe(0);

    fireEvent.click(screen.getByText("本机 API 令牌"));
    await screen.findByText("显示令牌");

    expect(tokenGetCalls(client)).toBe(0);
    expect(screen.queryByText("ms_admin_secret_token_9876543210")).toBeNull();
    expect(document.querySelector('[data-copy-value="ms_admin_secret_token_9876543210"]')).toBeNull();
  });

  it("opens confirmation dialog on reveal click and does not call mistral.token.get when cancelled", async () => {
    const { client, tokenValue } = setupConnectionView();

    fireEvent.click(screen.getByText("本机 API 令牌"));
    fireEvent.click(await screen.findByText("显示令牌"));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("确认显示本机访问令牌")).toBeTruthy();
    expect(tokenGetCalls(client)).toBe(0);

    fireEvent.click(within(dialog).getByText("取消"));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(tokenGetCalls(client)).toBe(0);
    expect(screen.queryByText(tokenValue)).toBeNull();
  });

  it("fetches and reveals token only after confirmation, clears it on hide, and requires re-confirmation", async () => {
    const { client, tokenValue } = setupConnectionView();

    fireEvent.click(screen.getByText("本机 API 令牌"));
    fireEvent.click(await screen.findByText("显示令牌"));

    const dialog1 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog1).getByText("确认显示"));

    await waitFor(() => {
      expect(client.invoke).toHaveBeenCalledWith("mistral.token.get", {}, undefined);
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(screen.getByText(tokenValue)).toBeTruthy();
    expect(document.querySelector(`[data-copy-value="${tokenValue}"]`)).not.toBeNull();
    expect(tokenGetCalls(client)).toBe(1);

    fireEvent.click(screen.getByText("隐藏令牌"));
    await screen.findByText("显示令牌");
    expect(screen.queryByText(tokenValue)).toBeNull();
    expect(document.querySelector(`[data-copy-value="${tokenValue}"]`)).toBeNull();
    expect(screen.getByText("********")).toBeTruthy();

    fireEvent.click(screen.getByText("显示令牌"));
    const dialog2 = await screen.findByRole("dialog");
    expect(tokenGetCalls(client)).toBe(1);

    fireEvent.click(within(dialog2).getByText("确认显示"));
    await waitFor(() => {
      expect(tokenGetCalls(client)).toBe(2);
    });
    expect(screen.getByText(tokenValue)).toBeTruthy();
  });
});
