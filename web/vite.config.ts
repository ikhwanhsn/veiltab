import { defineConfig } from "vite";

export default defineConfig({
  base: "/veiltab/app/",
  build: { target: "es2022" },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
  worker: { format: "es" },
  server: { proxy: { "/veiltab/call": "http://127.0.0.1:9000", "/veiltab/observer": "http://127.0.0.1:9000" } },
});
