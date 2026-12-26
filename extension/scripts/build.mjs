import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";
import fs from "node:fs/promises";
import path from "node:path";
import { safeRm } from "../../scripts/safefs.mjs";

const root = path.resolve(import.meta.dirname, "..");
const sharedDir = path.resolve(root, "../shared");
const devManagerUrlRaw = (process.env.MISTRAL_DEV_MANAGER_URL || "").trim().replace(/\/+$/, "");
let devManagerUrl = "";
if (devManagerUrlRaw) {
  const parsed = new URL(devManagerUrlRaw);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    !["127.0.0.1", "localhost"].includes(parsed.hostname) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/"
  ) {
    throw new Error(`Invalid MISTRAL_DEV_MANAGER_URL: ${devManagerUrlRaw}`);
  }
  devManagerUrl = parsed.origin;
}
const out = path.resolve(root, devManagerUrl ? "dist-dev" : "dist");
const goEmbedOut = path.resolve(root, "../internal/app/extdist");
const key = (await fs.readFile(path.join(root, "manifest-key.txt"), "utf8")).trim();
const { version } = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
const bundleVersion = `${version}-${devManagerUrl ? "dev" : "prod"}`;
const defineFlags = {
  __MISTRAL_BUNDLE_VERSION__: JSON.stringify(bundleVersion),
  ...(devManagerUrl
    ? { __MISTRAL_DEV_MANAGER_URL__: JSON.stringify(devManagerUrl) }
    : {}),
};

await safeRm(out, { recursive: true, force: true });
await fs.mkdir(out, { recursive: true });

await fs.cp(path.join(root, "static"), out, {
  recursive: true,
  filter: (src) => !["options.html", "pdf.html", "offscreen.html"].includes(path.basename(src)),
});

await viteBuild({
  configFile: path.join(root, "vite.config.ts"),
  logLevel: "warn",
  define: defineFlags,
  ...(devManagerUrl
    ? {
        build: { outDir: out, emptyOutDir: false },
      }
    : {}),
});

await fs.mkdir(path.join(out, "assets"), { recursive: true });
await fs.copyFile(
  path.join(root, "node_modules/pdfjs-dist/build/pdf.worker.min.mjs"),
  path.join(out, "assets/pdf.worker.min.mjs"),
);

for (const entry of ["background", "content", "shadow-hook"]) {
  await esbuild({
    entryPoints: [path.join(root, "src", entry + ".ts")],
    outfile: path.join(out, entry + ".js"),
    bundle: true,
    alias: {
      "@shared": sharedDir,
    },
    define: defineFlags,
    loader: { ".css": "text" },
    format: ["content", "shadow-hook"].includes(entry) ? "iife" : "esm",
    platform: "browser",
    target: "chrome120",
    minify: true,
    sourcemap: false,
    legalComments: "eof",
  });
}

const manifest = {
  manifest_version: 3,
  default_locale: "zh_CN",
  name: "__MSG_extName__",
  version,
  description: "__MSG_extDescription__",
  icons: {
    16: "icons/icon-16.png",
    32: "icons/icon-32.png",
    48: "icons/icon-48.png",
    128: "icons/icon-128.png",
  },
  key,
  minimum_chrome_version: "120",
  permissions: [
    "activeTab",
    "scripting",
    "storage",
    "contextMenus",
    "webNavigation",
  ],
  host_permissions: [
    "http://127.0.0.1/*",
    "http://localhost/*",
  ],
  optional_host_permissions: [
    "https://*/*",
    "http://*/*",
  ],
  background: { service_worker: "background.js", type: "module" },
  options_ui: { page: "options.html", open_in_tab: true },
  content_security_policy: {
    extension_pages: "script-src 'self'; object-src 'self'",
  },
  commands: {
    "translate-page": {
      suggested_key: { default: "Alt+Q" },
      description: "__MSG_cmdTranslatePage__",
    },
    "toggle-mode": {
      suggested_key: { default: "Alt+Shift+B" },
      description: "__MSG_cmdToggleMode__",
    },
    "restore-original": {
      suggested_key: { default: "Alt+Shift+O" },
      description: "__MSG_cmdRestoreOriginal__",
    },
    "translate-selection": {
      suggested_key: { default: "Alt+Shift+S" },
      description: "__MSG_cmdTranslateSelection__",
    },
  },
};

await fs.writeFile(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2));

if (!devManagerUrl) {
  // Sync built extension assets into Go embed directory (preserving .keep)
  await fs.mkdir(goEmbedOut, { recursive: true });
  const existingEmbed = await fs.readdir(goEmbedOut);
  for (const item of existingEmbed) {
    if (item === ".keep") continue;
    await safeRm(path.join(goEmbedOut, item), { recursive: true, force: true });
  }
  await fs.cp(out, goEmbedOut, { recursive: true });
}

console.log(out);
