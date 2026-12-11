import { defineConfig } from "vite";
// The relayer SDK runs WASM with threads: the page must be cross-origin isolated (COOP/COEP headers), here and on the host.
export default defineConfig({
  base: "./",
  server: { headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } },
  preview: { headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } },
  build: { target: "es2022" },
});
