import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

const pages = ["index", "how-it-works", "security", "roadmap", "about", "demo", "auditor", "app", "status"];

/** Where /veiltab requests go in `vite dev` and `vite preview`: a local agent by default, or VEILTAB_API=https://veiltab.vercel.app. */
const api = process.env.VEILTAB_API ?? "http://127.0.0.1:9000";
const proxy = Object.fromEntries(["^/veiltab$", "/veiltab/call", "/veiltab/observer", "/veiltab/warm", "/veiltab/trial", "/veiltab/status"].map((path) => [path, { target: api, changeOrigin: true }]));

const { veilTab } = JSON.parse(readFileSync(resolve(__dirname, "../shared/deployments/bsc-testnet.json"), "utf8")) as { veilTab: string };

/** Fills in the shared partials and %VEILTAB%, the live contract address from the deployment record. */
function partials(): Plugin {
  const read = (name: string) => readFileSync(resolve(__dirname, "partials", `${name}.html`), "utf8");
  return {
    name: "veiltab-partials",
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        const page = basename(ctx.filename, ".html");
        return html
          .replace("<!--@head-->", read("head"))
          .replace("<!--@nav-->", read("nav"))
          .replace("<!--@footer-->", read("footer"))
          .replace("<!--@trial-->", read("trial"))
          .replaceAll("%VEILTAB%", veilTab)
          .replace(new RegExp(`data-page="${page}"`, "g"), `data-page="${page}" aria-current="page"`);
      },
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [partials()],
  build: {
    target: "es2022",
    rollupOptions: {
      input: Object.fromEntries(pages.map((p) => [p, resolve(__dirname, `${p}.html`)])),
    },
  },
  worker: { format: "es" },
  server: { proxy },
  preview: { proxy },
});
