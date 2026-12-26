import { defineConfig } from "vite";
import path from "node:path";

export default defineConfig(({ command }) => ({
  root: path.resolve(import.meta.dirname),
  base: "./",
  // Dev preview (preview.html) serves icons from static/; the build copies static/ itself.
  publicDir: command === "serve" ? "static" : false,
  plugins:
    command === "serve"
      ? [
          {
            // In-page code imports CSS as text (esbuild "text" loader in scripts/build.mjs); mirror that in dev.
            name: "inpage-css-as-text",
            enforce: "pre" as const,
            async resolveId(source: string, importer?: string) {
              if (!importer || !source.endsWith(".css")) return null;
              if (!/[\\/]src[\\/]inpage[\\/]/.test(importer)) return null;
              const resolved = await this.resolve(source, importer, {
                skipSelf: true,
              });
              return resolved ? `${resolved.id}?inline` : null;
            },
          },
        ]
      : [],
  resolve: {
    alias: {
      "@shared": path.resolve(import.meta.dirname, "../shared"),
      // The directory alias below bypasses preact's exports map; dev JSX needs this entry.
      "preact/jsx-dev-runtime": path.resolve(
        import.meta.dirname,
        "node_modules/preact/jsx-runtime",
      ),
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
    target: "chrome120",
  },
  build: {
    outDir: path.resolve(import.meta.dirname, "dist"),
    emptyOutDir: false,
    target: "chrome120",
    sourcemap: false,
    rollupOptions: {
      input: {
        options: path.resolve(import.meta.dirname, "options.html"),
        pdf: path.resolve(import.meta.dirname, "pdf.html"),
      },
      output: {
        entryFileNames: "assets/[name].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
}));
