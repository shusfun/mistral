import { defineConfig } from "vite";
import path from "node:path";

export default defineConfig({
  root: path.resolve(import.meta.dirname),
  base: "/manage/",
  resolve: {
    alias: {
      "@shared": path.resolve(import.meta.dirname, "../shared"),
      preact: path.resolve(import.meta.dirname, "node_modules/preact"),
    },
  },
  server: {
    fs: {
      allow: [path.resolve(import.meta.dirname, "..")],
    },
  },
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "preact",
    target: "es2022",
  },
  build: {
    outDir: path.resolve(import.meta.dirname, "../internal/app/static"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      input: {
        main: path.resolve(import.meta.dirname, "index.html"),
      },
    },
  },
});
