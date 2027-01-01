import path from "node:path";
import { fileURLToPath } from "node:url";
import { createExtensionViteConfig } from "@berth/ui-sdk/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const uiRoot = path.dirname(fileURLToPath(import.meta.url));
const sdkViteConfig = createExtensionViteConfig({
  entry: path.resolve(uiRoot, "src/index.tsx"),
  namespace: "mistral",
  outDir: path.resolve(uiRoot, "../dist/ui"),
  fileName: "index",
  sourcemap: false,
});

export default defineConfig({
  root: uiRoot,
  plugins: [react()],
  build: {
    ...sdkViteConfig.build,
    lib: {
      ...sdkViteConfig.build.lib,
      formats: [...sdkViteConfig.build.lib.formats],
    },
    emptyOutDir: true,
    rollupOptions: {
      ...sdkViteConfig.build.rollupOptions,
      external: [...sdkViteConfig.build.rollupOptions.external],
      output: {
        ...sdkViteConfig.build.rollupOptions.output,
        assetFileNames: (assetInfo) => {
          if (assetInfo.name && assetInfo.name.endsWith(".css")) {
            return "style.css";
          }
          return "assets/[name]-[hash][extname]";
        },
      },
    },
  },
});
