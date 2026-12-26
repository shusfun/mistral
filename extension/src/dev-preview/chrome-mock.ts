// Dev-only preview harness: a stand-in for the extension background so the real
// settings page, in-page content script and PDF reader render outside Chrome.
// Only served by `npm run preview:dev`; never part of the extension build.

import pkg from "../../package.json";

type Handler = (msg: any) => unknown | Promise<unknown>;
type Listener = (
  m: any,
  s: { id: string },
  respond: (r: unknown) => void,
) => unknown;

export const params = new URLSearchParams(location.search);
export const EXTENSION_ID = "qingyipreviewextensionid0000000";

const listeners: Listener[] = [];

export function emitToPage(message: unknown) {
  for (const l of listeners) l(message, { id: EXTENSION_ID }, () => {});
}

export function installChromeMock(handlers: Record<string, Handler>) {
  const storage: Record<string, unknown> = {};
  const runtime = {
    id: EXTENSION_ID,
    getManifest: () => ({ version: pkg.version }),
    getURL: (p: string) =>
      p === "assets/pdf.worker.min.mjs"
        ? "/node_modules/pdfjs-dist/build/pdf.worker.min.mjs"
        : `/${p.replace(/^\//, "")}`,
    async sendMessage(msg: any) {
      const h = handlers[msg?.type];
      if (!h) return { ok: true, data: {} };
      try {
        return { ok: true, data: await h(msg) };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    onMessage: {
      addListener: (l: Listener) => listeners.push(l),
      removeListener: () => {},
    },
  };
  (globalThis as any).chrome = {
    runtime,
    storage: {
      local: {
        get: async (keys: string[] | string) => {
          const out: Record<string, unknown> = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            if (k in storage) out[k] = storage[k];
          }
          return out;
        },
        set: async (v: Record<string, unknown>) => Object.assign(storage, v),
        remove: async () => {},
      },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: { create: async () => ({}) },
    permissions: { request: async () => true, contains: async () => true },
    commands: {
      getAll: (cb: (list: unknown[]) => void) =>
        cb([
          {
            name: "translate-page",
            shortcut: "Alt+Q",
            description: "翻译当前网页",
          },
          {
            name: "toggle-mode",
            shortcut: "Alt+Shift+B",
            description: "切换双语 / 仅译文",
          },
          {
            name: "restore-original",
            shortcut: "Alt+Shift+O",
            description: "恢复原文",
          },
          {
            name: "translate-selection",
            shortcut: "Alt+Shift+S",
            description: "翻译选中文本",
          },
        ]),
    },
    extension: {
      isAllowedFileSchemeAccess: (cb: (v: boolean) => void) => cb(false),
    },
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
