import { defineConfig, type PluginOption } from "vite";
import path from "node:path";

// 开发服务器把 /api 转给本机隔离的 mistral 实例（MISTRAL_DEV_BACKEND，默认 127.0.0.1:19852）。
// 不改 Host：后端只校验回环地址，Origin 与 Host 同源时放行。
const devBackend = process.env.MISTRAL_DEV_BACKEND || "http://127.0.0.1:19852";

export default defineConfig(async ({ command }) => {
  const plugins: PluginOption[] = [];
  if (command === "serve" && process.env.MISTRAL_MOCK !== "off") {
    // 假数据层只在开发模式加载，生产构建不会解析到这个模块。
    const { devMockPlugin } = await import("./dev-mock/plugin");
    plugins.push(devMockPlugin({ backend: devBackend }));
  }
  return {
    root: path.resolve(import.meta.dirname),
    base: "/manage/",
    plugins,
    resolve: {
      alias: [
        { find: "@shared", replacement: path.resolve(import.meta.dirname, "../shared") },
        // 目录别名绕过了 preact 的 exports 映射；开发模式的 jsx-dev-runtime 需单独指过去。
        {
          find: /^preact\/jsx-dev-runtime$/,
          replacement: path.resolve(import.meta.dirname, "node_modules/preact/jsx-runtime/dist/jsxRuntime.mjs"),
        },
        { find: /^preact(?=\/|$)/, replacement: path.resolve(import.meta.dirname, "node_modules/preact") },
      ],
    },
    server: {
      port: Number(process.env.MISTRAL_WEB_PORT || 19853),
      strictPort: true,
      host: "127.0.0.1",
      fs: {
        allow: [path.resolve(import.meta.dirname, "..")],
      },
      proxy: {
        "/api": { target: devBackend, changeOrigin: false, ws: false },
        "/v1": { target: devBackend, changeOrigin: false },
        "/healthz": { target: devBackend, changeOrigin: false },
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
  };
});
